import "server-only";

import {
  type AccountUnlimitedPassHolding,
  readAccountUnlimitedPassHoldings,
} from "@deskohub/workspace-backend/features/passes/backend/account-pass-holdings";
import type {
  UnlimitedAutoRenewalFailure,
  UnlimitedAutoRenewalStopReason,
} from "@deskohub/workspace-backend/features/passes/backend/unlimited-auto-renewals";
import { Effect } from "effect";
import { cache } from "react";
import type { Locale } from "@/features/i18n";
import type { OrderId } from "@/features/order";
import { accountUnlimitedPassHoldingsWithTransport } from "@/features/passes/backend/passes-transport.server";
import { getPassTierName } from "@/features/passes/pass-offer.i18n";
import {
  getPassPurchaseStatusPath,
  getUnlimitedAccessPath,
  getUnlimitedRenewalPath,
} from "@/features/passes/routes";
import { runWorkspaceEffectOrElse } from "@/shared/backend/workspace-effect";
import { formatMoney } from "@/shared/money/money";
import {
  formatInstantDate,
  formatPlainDate,
  formatPlainDateRange,
} from "@/shared/utils/date-time-format";
import { workspaceSiteConstants } from "@/shared/utils/site-constants";

export type AccountUnlimitedAutoRenewal =
  | {
      readonly status: "pending";
      readonly canChangeCard?: true;
      readonly inProgress?: true;
      readonly latestCardOrderId?: string;
      readonly nextRenewalOn: string;
      readonly amount: string;
    }
  | {
      readonly status: "cancelled";
      readonly inProgress?: true;
      readonly reason?: UnlimitedAutoRenewalStopReason;
      readonly failure?: UnlimitedAutoRenewalFailure;
    }
  | { readonly status: "unavailable" };

export type AccountUnlimitedPass = {
  readonly orderId: OrderId;
  readonly tier: string;
  readonly boughtOn?: string;
  readonly boughtForYou: boolean;
  readonly period: string;
  readonly endsOn?: string;
  readonly statusPath?: string;
  readonly renewalPath?: string;
  readonly autoRenewal?: AccountUnlimitedAutoRenewal;
  readonly seating:
    | { readonly kind: "shared" }
    | { readonly kind: "assigned"; readonly name?: string };
} & (
  | { readonly status: "upcoming"; readonly startsOn: string }
  | {
      readonly status: "active";
      readonly day: number;
      readonly totalDays: number;
      readonly daysLeft: number;
      readonly accessPath: string;
    }
  | { readonly status: "expired" | "ended" }
);

export type AccountUnlimitedPasses =
  | readonly AccountUnlimitedPass[]
  | "unavailable";

const timeZone = workspaceSiteConstants.location.timeZone;

const formatAccountAutoRenewal = (
  autoRenewal: NonNullable<AccountUnlimitedPassHolding["autoRenewal"]>,
  locale: Locale
): AccountUnlimitedAutoRenewal => {
  if (autoRenewal.status === "pending") {
    return {
      status: "pending",
      nextRenewalOn: formatPlainDate({
        date: Temporal.PlainDate.from(autoRenewal.nextRenewalOn),
        locale,
      }),
      ...(autoRenewal.canChangeCard && { canChangeCard: true as const }),
      ...(autoRenewal.inProgress && { inProgress: true as const }),
      ...(autoRenewal.latestCardOrderId && {
        latestCardOrderId: autoRenewal.latestCardOrderId,
      }),
      amount: formatMoney(autoRenewal.amount, locale),
    };
  }
  if (autoRenewal.status === "cancelled") {
    return {
      status: "cancelled",
      ...(autoRenewal.inProgress && { inProgress: true as const }),
      ...(autoRenewal.reason && { reason: autoRenewal.reason }),
      ...(autoRenewal.failure && { failure: autoRenewal.failure }),
    };
  }
  return { status: autoRenewal.status };
};

/** Formats the holdings for the account page in `locale`. */
const formatAccountUnlimitedPass = (
  pass: AccountUnlimitedPassHolding,
  locale: Locale
): AccountUnlimitedPass => {
  const start = Temporal.PlainDate.from(pass.firstDay);
  const lastDay = Temporal.PlainDate.from(pass.lastDay);
  const summary = {
    orderId: pass.orderId,
    tier: getPassTierName(pass.tier, locale),
    ...(pass.boughtAt && {
      boughtOn: formatInstantDate({
        instant: Temporal.Instant.from(pass.boughtAt),
        locale,
        timeZone,
      }),
    }),
    boughtForYou: pass.boughtForYou,
    period:
      Temporal.PlainDate.compare(start, lastDay) < 0
        ? formatPlainDateRange({ start, end: lastDay, locale })
        : formatPlainDate({ date: start, locale }),
    endsOn: formatPlainDate({ date: lastDay, locale }),
    seating: pass.seating,
    ...(pass.canViewOrderStatus && {
      statusPath: getPassPurchaseStatusPath(locale, pass.orderId),
    }),
    ...(pass.renewable && {
      renewalPath: getUnlimitedRenewalPath(locale, pass.orderId),
    }),
    ...(pass.autoRenewal && {
      autoRenewal: formatAccountAutoRenewal(pass.autoRenewal, locale),
    }),
  };
  switch (pass.status) {
    case "active":
      return {
        ...summary,
        status: "active",
        day: pass.day,
        totalDays: pass.totalDays,
        daysLeft: pass.daysLeft,
        accessPath: getUnlimitedAccessPath(locale, pass.orderId),
      };
    case "upcoming":
      return {
        ...summary,
        status: "upcoming",
        startsOn: formatPlainDate({ date: start, locale }),
      };
    default:
      return { ...summary, status: pass.status };
  }
};

export const loadAccountUnlimitedPasses = (locale: Locale) =>
  readAccountUnlimitedPassHoldings().pipe(
    Effect.map(
      (passes): AccountUnlimitedPasses =>
        passes === "unavailable"
          ? passes
          : passes.map((pass) => formatAccountUnlimitedPass(pass, locale))
    )
  );

export const loadCustomerAccountUnlimitedPasses = cache((locale: Locale) =>
  accountUnlimitedPassHoldingsWithTransport(locale).pipe(
    Effect.map(
      (passes): AccountUnlimitedPasses =>
        passes === "unavailable"
          ? passes
          : passes.map((pass) => formatAccountUnlimitedPass(pass, locale))
    ),
    runWorkspaceEffectOrElse("account.unlimited-passes", {
      boundary: "page",
      failureCode: "account.unlimited-passes.unavailable",
      orElse: (): AccountUnlimitedPasses => "unavailable",
    })
  )
);
