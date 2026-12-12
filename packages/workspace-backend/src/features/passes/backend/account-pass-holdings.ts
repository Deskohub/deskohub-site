import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import type {
  EntryPackProduct,
  PassTier,
  UnlimitedPassProduct,
} from "@deskohub/workspace-domain/features/passes/pass-offer";
import { isUnlimitedPassRenewalEligible } from "@deskohub/workspace-domain/features/passes/unlimited-pass";
import { getUnlimitedPassAccessDay } from "@deskohub/workspace-domain/features/passes/unlimited-pass-period";
import { getCurrentWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import {
  currentInstant,
  currentPlainDate,
  type PlainDate,
  plainDateStringSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { Effect, type Layer } from "effect";
import { catchRecoverableCause } from "../../../shared/recoverable-cause";
import { CurrentCustomerAccount } from "../../account/backend/current-customer-account";
import type { CustomerProfileService } from "../../account/backend/customer-profile.service";
import { AdvisoryAvailabilityInventory } from "../../reservation/backend/availability-inventory";
import {
  type EntryPackGiftState,
  recoverEntryPackGiftClaims,
} from "./entry-pack-gift-states";
import { getHeldEntryPackStatus, listHeldEntryPacks } from "./held-entry-packs";
import { listHeldUnlimitedPasses } from "./held-unlimited-passes";
import { readBoughtPassGifts, readHeldPassGiftBuyers } from "./pass-gift-reads";
import { canHolderViewPassOrderStatus } from "./pass-order-status-access";
import {
  listUnlimitedAutoRenewals,
  type UnlimitedAutoRenewal,
  type UnlimitedAutoRenewalStopReason,
} from "./unlimited-auto-renewals";

/** An Entry Pack the signed-in customer holds, before locale formatting. */
export type AccountEntryPackHolding = {
  readonly orderId: OrderId;
  readonly tier: PassTier;
  readonly entryCount: number;
  readonly entriesLeft: number;
  /** When the holder bought it; absent for a complimentary grant. */
  readonly boughtAt?: string;
  readonly validUntil: PlainDate;
  readonly status: "active" | "expired" | "depleted" | "ended";
  readonly bookable: boolean;
  readonly canViewOrderStatus: boolean;
  readonly gift?: { readonly buyerName?: string };
};

/** A pass the signed-in customer bought for someone else. */
export type AccountBoughtPassGift = EntryPackGiftState & {
  readonly orderId: OrderId;
  readonly product: EntryPackProduct | UnlimitedPassProduct;
  readonly maskedHolderEmail?: string;
};

export type AccountEntryPackHoldings =
  | {
      readonly held: readonly AccountEntryPackHolding[];
      readonly boughtForOthers: readonly AccountBoughtPassGift[];
    }
  | "unavailable";

/** The holder's planned renewal of a self-bought Unlimited Pass. */
export type AccountUnlimitedAutoRenewalHolding =
  | {
      readonly status: "pending";
      readonly canChangeCard?: true;
      readonly latestCardOrderId?: string;
      readonly nextRenewalOn: PlainDate;
      readonly amount: Money;
    }
  | {
      readonly status: "cancelled";
      readonly reason?: UnlimitedAutoRenewalStopReason;
    }
  | { readonly status: "unavailable" };

export type AccountUnlimitedPassHoldings =
  | readonly AccountUnlimitedPassHolding[]
  | "unavailable";

/** An Unlimited Pass the signed-in customer holds, before locale formatting. */
export type AccountUnlimitedPassHolding = {
  readonly orderId: OrderId;
  readonly tier: PassTier;
  /** When the holder bought it; absent for a complimentary grant. */
  readonly boughtAt?: string;
  readonly boughtForYou: boolean;
  readonly firstDay: PlainDate;
  readonly lastDay: PlainDate;
  readonly seating:
    | { readonly kind: "shared" }
    | { readonly kind: "assigned"; readonly name?: string };
  readonly canViewOrderStatus: boolean;
  readonly renewable: boolean;
  readonly autoRenewal?: AccountUnlimitedAutoRenewalHolding;
} & (
  | { readonly status: "upcoming" }
  | {
      readonly status: "active";
      readonly day: number;
      readonly totalDays: number;
      readonly daysLeft: number;
    }
  | { readonly status: "expired" | "ended" }
);

const timeZone = workspaceSiteConstants.location.timeZone;

const plainDate = (date: Temporal.PlainDate): PlainDate =>
  plainDateStringSchema.make(date.toString());

/**
 * Reads the Entry Packs the signed-in customer holds and the passes they
 * bought for others. Retries any gift claim the verified sign-in could not
 * complete first, so this read can write.
 */
export const readAccountEntryPackHoldings = Effect.fn(
  "readAccountEntryPackHoldings"
)(function* <R>(profileLayer: Layer.Layer<CustomerProfileService, unknown, R>) {
  const account = yield* CurrentCustomerAccount;
  const standing = yield* account.peek;
  if (standing.kind === "review") {
    return { held: [], boughtForOthers: [] } satisfies AccountEntryPackHoldings;
  }
  if (
    (standing.kind !== "linked" && standing.kind !== "unlinked") ||
    standing.reviewMarker !== "absent"
  ) {
    return "unavailable" satisfies AccountEntryPackHoldings;
  }

  const { accountId, verifiedSignInAt } = standing.session;
  yield* recoverEntryPackGiftClaims(accountId, verifiedSignInAt);
  const [packs, today, boughtForOthers] = yield* Effect.all(
    [
      listHeldEntryPacks(accountId),
      currentPlainDate(timeZone),
      readBoughtPassGifts(accountId),
    ],
    { concurrency: "unbounded" }
  );
  const giftBuyers = yield* readHeldPassGiftBuyers(
    accountId,
    packs.map(({ id }) => id),
    profileLayer
  );
  const held = packs.map((pack): AccountEntryPackHolding => {
    const status = getHeldEntryPackStatus(pack, today);
    return {
      orderId: pack.id,
      tier: pack.tier,
      entryCount: pack.entryCount,
      entriesLeft: pack.entriesLeft,
      ...(!pack.complimentary && { boughtAt: pack.paidAt.toString() }),
      validUntil: pack.validUntil,
      status,
      bookable:
        status === "active" &&
        pack.entriesLeft > 0 &&
        (pack.giftIssuedAt === null || pack.giftClaimedAt !== null) &&
        pack.giftPaymentIsUsable,
      canViewOrderStatus: pack.canViewOrderStatus === true,
      ...(giftBuyers.has(pack.id) && {
        gift: { buyerName: giftBuyers.get(pack.id) },
      }),
    };
  });
  return { held, boughtForOthers } satisfies AccountEntryPackHoldings;
});

const readDeskNames = (deskIds: readonly (string | null)[]) =>
  deskIds.some((deskId) => deskId !== null)
    ? Effect.flatMap(
        AdvisoryAvailabilityInventory,
        (inventory) => inventory.tables
      ).pipe(
        Effect.map(
          (tables) =>
            new Map(tables.map((table) => [table.id, table.name?.trim()]))
        ),
        catchRecoverableCause(() =>
          Effect.succeed(new Map<string, string | undefined>())
        )
      )
    : Effect.succeed(new Map<string, string | undefined>());

/**
 * Reads the Unlimited Passes the signed-in customer holds. Retries any gift
 * claim the verified sign-in could not complete first, so this read can write.
 */
export const readAccountUnlimitedPassHoldings = Effect.fn(
  "readAccountUnlimitedPassHoldings"
)(function* () {
  const account = yield* CurrentCustomerAccount;
  const standing = yield* account.peek;
  if (standing.kind === "unavailable") return "unavailable" as const;
  if (standing.kind !== "linked" && standing.kind !== "unlinked") return [];
  if (standing.reviewMarker === "unreadable") return "unavailable" as const;

  const { accountId, verifiedSignInAt } = standing.session;
  yield* recoverEntryPackGiftClaims(accountId, verifiedSignInAt);
  const { passes, now, autoRenewals } = yield* Effect.all(
    {
      passes: listHeldUnlimitedPasses(accountId),
      now: currentInstant,
      autoRenewals: listUnlimitedAutoRenewals(accountId).pipe(
        catchRecoverableCause(() =>
          Effect.logWarning("account.unlimited-auto-renewals.unavailable").pipe(
            Effect.as("unavailable" as const)
          )
        )
      ),
    },
    { concurrency: "unbounded" }
  );
  const today = getCurrentWorkspaceDate(now);
  const deskNames = yield* readDeskNames(passes.map(({ deskId }) => deskId));
  return passes.flatMap((pass): AccountUnlimitedPassHolding[] =>
    toUnlimitedPassHolding(pass, {
      accountId,
      now,
      today,
      deskNames,
      autoRenewals,
    })
  );
});

function autoRenewalOf(
  pass: Effect.Success<ReturnType<typeof listHeldUnlimitedPasses>>[number],
  accountId: CustomerAccountId,
  autoRenewals: ReadonlyMap<OrderId, UnlimitedAutoRenewal> | "unavailable",
  today: Temporal.PlainDate,
  isPast: boolean
): { readonly autoRenewal?: AccountUnlimitedAutoRenewalHolding } {
  if (autoRenewals === "unavailable") {
    const renewalUnavailable =
      !isPast &&
      pass.autoRenew &&
      pass.paymentState === "paid" &&
      pass.buyerAccountId === accountId &&
      pass.status === "active";
    return renewalUnavailable ? { autoRenewal: { status: "unavailable" } } : {};
  }
  const autoRenewal = autoRenewals.get(pass.orderId);
  if (!autoRenewal) return {};
  if (autoRenewal.status === "pending") {
    if (
      isPast ||
      Temporal.PlainDate.compare(autoRenewal.nextRenewalOn, today) <= 0
    ) {
      return {};
    }
    return {
      autoRenewal: {
        status: "pending",
        nextRenewalOn: autoRenewal.nextRenewalOn,
        ...(autoRenewal.canChangeCard && { canChangeCard: true as const }),
        ...(autoRenewal.latestCardOrderId && {
          latestCardOrderId: autoRenewal.latestCardOrderId,
        }),
        amount: autoRenewal.amount,
      },
    };
  }
  return {
    autoRenewal: {
      status: "cancelled",
      ...(autoRenewal.reason && { reason: autoRenewal.reason }),
    },
  };
}

function toUnlimitedPassHolding(
  pass: Effect.Success<ReturnType<typeof listHeldUnlimitedPasses>>[number],
  {
    accountId,
    now,
    today,
    deskNames,
    autoRenewals,
  }: {
    readonly accountId: CustomerAccountId;
    readonly now: Temporal.Instant;
    readonly today: Temporal.PlainDate;
    readonly deskNames: ReadonlyMap<string, string | undefined>;
    readonly autoRenewals:
      | ReadonlyMap<OrderId, UnlimitedAutoRenewal>
      | "unavailable";
  }
): AccountUnlimitedPassHolding[] {
  const acquiredAt =
    pass.paymentState === "complimentary" ? pass.grantedAt : pass.paidAt;
  if (acquiredAt === null) return [];

  const start = Temporal.PlainDate.from(pass.validFrom);
  const end = Temporal.PlainDate.from(pass.accessEndsOn ?? pass.validUntil);
  const accessDay = getUnlimitedPassAccessDay({ ...pass, date: today });
  const issued =
    pass.paymentState === "paid" || pass.paymentState === "complimentary";
  const isActive = Boolean(accessDay && (pass.status !== "active" || issued));
  const isUpcoming =
    !isActive &&
    pass.status === "active" &&
    issued &&
    Temporal.PlainDate.compare(today, start) < 0;
  const isPast = !isActive && !isUpcoming;

  const summary = {
    orderId: pass.orderId,
    tier: pass.tier,
    ...(pass.paymentState === "paid" && { boughtAt: acquiredAt.toString() }),
    boughtForYou:
      pass.paymentState === "paid" && pass.buyerAccountId !== accountId,
    firstDay: pass.validFrom,
    lastDay: plainDate(end.subtract({ days: 1 })),
    seating:
      pass.tier === "open-space"
        ? ({ kind: "shared" } as const)
        : ({
            kind: "assigned",
            name: pass.deskId ? deskNames.get(pass.deskId) : undefined,
          } as const),
    canViewOrderStatus: canHolderViewPassOrderStatus(pass, accountId),
    renewable:
      pass.paymentState === "paid" &&
      !pass.renewalOverlaps &&
      isUnlimitedPassRenewalEligible(pass, now),
    ...autoRenewalOf(pass, accountId, autoRenewals, today, isPast),
  };

  if (accessDay && isActive) {
    return [
      {
        ...summary,
        status: "active",
        day: accessDay.day,
        totalDays: accessDay.totalDays,
        daysLeft: accessDay.totalDays - accessDay.day + 1,
      },
    ];
  }
  if (isUpcoming) {
    return [{ ...summary, status: "upcoming" }];
  }
  return [
    {
      ...summary,
      status:
        pass.status === "expired" ||
        (pass.status === "active" &&
          Temporal.PlainDate.compare(today, end) >= 0)
          ? "expired"
          : "ended",
    },
  ];
}
