import "server-only";

import {
  type AccountEntryPackHolding,
  type AccountEntryPackHoldings,
  readAccountEntryPackHoldings,
} from "@deskohub/workspace-backend/features/passes/backend/account-pass-holdings";
import { Effect, type Layer } from "effect";
import { cache } from "react";
import { CustomerProfileService } from "@/features/account/backend/customer-profile.service";
import type { Locale } from "@/features/i18n";
import type { OrderId } from "@/features/order";
import type { EntryPackGiftState } from "@/features/passes/backend/entry-pack-gift";
import { accountEntryPackHoldingsWithTransport } from "@/features/passes/backend/passes-transport.server";
import {
  type EntryPackSize,
  getEntryPackLastUsableDate,
} from "@/features/passes/pass-offer";
import { getPassTierName } from "@/features/passes/pass-offer.i18n";
import {
  getEntryPackBookingPath,
  getPassPurchaseStatusPath,
} from "@/features/passes/routes";
import { runWorkspaceEffectOrElse } from "@/shared/backend/workspace-effect";
import {
  formatInstantDate,
  formatPlainDate,
} from "@/shared/utils/date-time-format";
import { workspaceSiteConstants } from "@/shared/utils/site-constants";

export type AccountEntryPack = {
  readonly position: number;
  readonly tier: string;
  readonly entryCount: number;
  readonly entriesLeft: number;
  readonly boughtOn?: string;
  readonly lastUsableDay: string;
  readonly status: "active" | "expired" | "depleted" | "ended";
  readonly bookPath?: string;
  readonly statusPath?: string;
  readonly gift?: {
    readonly orderId: OrderId;
    readonly buyerName?: string;
  };
};

export type AccountBoughtPass = Omit<EntryPackGiftState, "canResend"> & {
  readonly orderId: OrderId;
  readonly statusPath: string;
  readonly tier: string;
  readonly maskedHolderEmail?: string;
} & (
    | {
        readonly product: "entry-pack";
        readonly entryCount: EntryPackSize;
        readonly canResend: boolean;
      }
    | { readonly product: "unlimited" }
  );

export type AccountPasses =
  | {
      readonly held: readonly AccountEntryPack[];
      readonly boughtForOthers: readonly AccountBoughtPass[];
    }
  | "unavailable";

const timeZone = workspaceSiteConstants.location.timeZone;

/** Formats the holdings for the account page in `locale`. */
function formatAccountPasses(
  holdings: AccountEntryPackHoldings,
  locale: Locale
): AccountPasses {
  if (holdings === "unavailable") return holdings;
  return {
    held: holdings.held.map((pack, position) =>
      toAccountEntryPack(pack, position, locale)
    ),
    boughtForOthers: holdings.boughtForOthers.map(
      ({ orderId, product, canResend, ...gift }): AccountBoughtPass => {
        const summary = {
          ...gift,
          orderId,
          statusPath: getPassPurchaseStatusPath(locale, orderId),
          tier: getPassTierName(product.tier, locale),
        };
        return product.kind === "unlimited"
          ? { ...summary, product: "unlimited" }
          : {
              ...summary,
              product: "entry-pack",
              entryCount: product.size,
              canResend,
            };
      }
    ),
  };
}

export const loadAccountPasses = (
  locale: Locale,
  profileLayer: Layer.Layer<
    CustomerProfileService,
    unknown
  > = CustomerProfileService.Live
) =>
  readAccountEntryPackHoldings(profileLayer).pipe(
    Effect.map((holdings) => formatAccountPasses(holdings, locale))
  );

export const loadCustomerAccountPasses = cache(
  (locale: Locale): Promise<AccountPasses> =>
    accountEntryPackHoldingsWithTransport(locale).pipe(
      Effect.map((holdings) => formatAccountPasses(holdings, locale)),
      runWorkspaceEffectOrElse("account.passes", {
        boundary: "page",
        failureCode: "account.passes.unavailable",
        orElse: () => "unavailable" as const,
      })
    )
);

function toAccountEntryPack(
  pack: AccountEntryPackHolding,
  position: number,
  locale: Locale
): AccountEntryPack {
  return {
    position,
    tier: getPassTierName(pack.tier, locale),
    entryCount: pack.entryCount,
    entriesLeft: pack.entriesLeft,
    ...(pack.boughtAt && {
      boughtOn: formatInstantDate({
        instant: Temporal.Instant.from(pack.boughtAt),
        locale,
        timeZone,
      }),
    }),
    lastUsableDay: formatPlainDate({
      date: getEntryPackLastUsableDate(pack.validUntil),
      locale,
    }),
    status: pack.status,
    ...(pack.bookable && {
      bookPath: getEntryPackBookingPath(locale, pack.orderId),
    }),
    ...(pack.canViewOrderStatus && {
      statusPath: getPassPurchaseStatusPath(locale, pack.orderId),
    }),
    gift: pack.gift && {
      orderId: pack.orderId,
      buyerName: pack.gift.buyerName,
    },
  };
}
