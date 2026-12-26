import { findReservationEntryClaim } from "./reservation-entry-claim";

export { findReservationEntryClaim } from "./reservation-entry-claim";

import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import type { PassStatus } from "@deskohub/workspace-domain/features/passes/pass";
import type { PassTier } from "@deskohub/workspace-domain/features/passes/pass-offer";
import type { EarlierBookingRelease } from "@deskohub/workspace-domain/features/reservation/earlier-booking-release";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import type { PlainDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  type AnyColumn,
  and,
  count,
  eq,
  gt,
  isNotNull,
  isNull,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { Data, Effect } from "effect";
import {
  type WorkspaceDatabaseClient,
  WorkspaceTransaction,
} from "../../../db/database.service";
import { customerAccounts } from "../../../db/schema/customer-accounts";
import { passAdministrationChanges } from "../../../db/schema/pass-administration-changes";
import { passEntryClaims } from "../../../db/schema/pass-entry-claims";
import { passPurchases } from "../../../db/schema/pass-purchases";
import { workspaceReservations } from "../../../db/schema/workspace-reservations";
import { WorkspaceLocks } from "../../../db/workspace-locks";
import { hasClaimablePassOrder } from "./entry-pack-payment-eligibility";
import { pendingPassChange } from "./pending-pass-change";
import { getUnlimitedPassCoverageTiers } from "./unlimited-pass-window";

export class EntryPackUnavailableError extends Data.TaggedError(
  "EntryPackUnavailableError"
)<EarlierBookingRelease> {}

export type EntryPackRedemption = {
  readonly passId: OrderId;
  readonly holderAccountId: CustomerAccountId;
  readonly date: PlainDate;
  readonly tier: PassTier;
};

export type EntryPackWithdrawalCancellation = {
  readonly passId: OrderId;
  readonly submittedOn: PlainDate;
};

/**
 * Paid bookings through the withdrawal date are retained. Unspent holds end.
 * Takes one withdrawal's values, or its columns in a query over many.
 */
export const isEntryPackClaimCancelledByWithdrawal = ({
  passId,
  submittedOn,
}:
  | EntryPackWithdrawalCancellation
  | { readonly passId: AnyColumn; readonly submittedOn: SQL }) =>
  and(
    eq(passEntryClaims.passId, passId),
    or(
      eq(passEntryClaims.status, "reserved"),
      and(
        eq(passEntryClaims.status, "consumed"),
        gt(passEntryClaims.date, submittedOn)
      )
    )
  );

type EntryPackRequest = Omit<EntryPackRedemption, "tier">;

const passForBooking = (
  db: WorkspaceDatabaseClient,
  request: EntryPackRequest
) =>
  and(
    eq(passPurchases.id, request.passId),
    eq(passPurchases.product, "entry-pack"),
    eq(passPurchases.holderAccountId, request.holderAccountId),
    eq(passPurchases.status, "active"),
    or(
      isNull(passPurchases.giftIssuedAt),
      and(isNotNull(passPurchases.giftClaimedAt), hasClaimablePassOrder(db))
    ),
    sql`${passPurchases.validFrom} <= ${request.date} and ${request.date} < ${passPurchases.validUntil}`
  );

/** The same eligibility for a new quote, a new claim and a released claim. */
const requireAvailableEntry = Effect.fn("requireAvailableEntry")(function* (
  db: WorkspaceDatabaseClient,
  request: EntryPackRedemption,
  entryCount: number
) {
  const [used] = yield* db
    .select({ entries: count() })
    .from(passEntryClaims)
    .where(
      and(
        eq(passEntryClaims.passId, request.passId),
        ne(passEntryClaims.status, "released")
      )
    );
  if ((used?.entries ?? 0) >= entryCount) {
    return yield* new EntryPackUnavailableError({});
  }

  const [sameDate] = yield* db
    .select({ reservationId: passEntryClaims.reservationId })
    .from(passEntryClaims)
    .innerJoin(passPurchases, eq(passPurchases.id, passEntryClaims.passId))
    .where(
      and(
        eq(passPurchases.holderAccountId, request.holderAccountId),
        eq(passEntryClaims.date, request.date),
        ne(passEntryClaims.status, "released")
      )
    )
    .limit(1);
  if (
    sameDate ||
    (yield* getUnlimitedPassCoverageTiers(db, request)).has(request.tier)
  ) {
    return yield* new EntryPackUnavailableError({});
  }
});

/** Reads the holder's active pack. New quotes also check its remaining entries. */
export const loadEntryPackRedemption = Effect.fn("loadEntryPackRedemption")(
  function* (
    db: WorkspaceDatabaseClient,
    request: EntryPackRequest,
    forNewQuote = false
  ) {
    const [pass] = yield* db
      .select({
        tier: passPurchases.tier,
        entryCount: passPurchases.entryCount,
      })
      .from(passPurchases)
      .where(passForBooking(db, request));
    if (!pass || pass.entryCount === null) {
      return yield* new EntryPackUnavailableError({});
    }
    const redemption = { ...request, tier: pass.tier };
    if (forNewQuote)
      yield* requireAvailableEntry(db, redemption, pass.entryCount);
    return redemption;
  }
);

/**
 * Checks availability under the locks used to admit a claim. The holder
 * lock serializes a date across packs. The pack row lock keeps its terms
 * stable while the ledger is counted.
 */
export const checkEntryPackClaim = Effect.fn("checkEntryPackClaim")(function* (
  reservationId: WorkspaceReservationId,
  request: EntryPackRequest & { readonly tier?: PassTier }
) {
  const { db } = yield* WorkspaceTransaction;
  yield* WorkspaceLocks.entryPackHolder(request.holderAccountId);
  // Unlimited activation, extension and reassignment take this same holder
  // row lock before adding coverage. Read it under the lock at admission.
  const [holder] = yield* db
    .select({ id: customerAccounts.id })
    .from(customerAccounts)
    .where(
      and(
        eq(customerAccounts.id, request.holderAccountId),
        isNull(customerAccounts.deletedAt)
      )
    )
    .for("no key update");
  if (!holder) return yield* new EntryPackUnavailableError({});

  const [pass] = yield* db
    .select({
      tier: passPurchases.tier,
      entryCount: passPurchases.entryCount,
    })
    .from(passPurchases)
    .where(passForBooking(db, request))
    .for("no key update");
  if (
    !pass ||
    pass.entryCount === null ||
    (request.tier && pass.tier !== request.tier)
  ) {
    return yield* new EntryPackUnavailableError({});
  }

  const [existing] = yield* db
    .select()
    .from(passEntryClaims)
    .where(eq(passEntryClaims.reservationId, reservationId));
  if (
    existing &&
    (existing.passId !== request.passId ||
      existing.date !== request.date ||
      existing.status === "consumed")
  ) {
    return yield* new EntryPackUnavailableError({});
  }
  // A claim that won admission can still finish. A released claim has to
  // qualify again, including against coverage added after the first hold.
  if (existing?.status === "reserved") return;
  yield* requireAvailableEntry(
    db,
    { ...request, tier: pass.tier },
    pass.entryCount
  );
});

export const reserveEntryPackClaim = Effect.fn("reserveEntryPackClaim")(
  function* (
    reservationId: WorkspaceReservationId,
    request: EntryPackRequest & { readonly tier?: PassTier }
  ) {
    const { db } = yield* WorkspaceTransaction;
    yield* checkEntryPackClaim(reservationId, request);
    yield* db
      .insert(passEntryClaims)
      .values({
        reservationId,
        passId: request.passId,
        date: request.date,
        status: "reserved",
      })
      .onConflictDoUpdate({
        target: passEntryClaims.reservationId,
        set: { status: "reserved" },
        setWhere: eq(passEntryClaims.status, "released"),
      });
  }
);

/** The original author, pass and date of a reservation's released claim. */
const findReleasedEntryPackClaim = Effect.fn("findReleasedEntryPackClaim")(
  function* (reservationId: WorkspaceReservationId) {
    const { db } = yield* WorkspaceTransaction;
    const [claim] = yield* db
      .select({
        passId: passEntryClaims.passId,
        date: passEntryClaims.date,
        holderAccountId: workspaceReservations.authorAccountId,
      })
      .from(passEntryClaims)
      .innerJoin(
        workspaceReservations,
        eq(workspaceReservations.id, passEntryClaims.reservationId)
      )
      .where(
        and(
          eq(passEntryClaims.reservationId, reservationId),
          eq(passEntryClaims.status, "released")
        )
      );
    if (!claim) return undefined;
    if (!claim.holderAccountId) return yield* new EntryPackUnavailableError({});
    return { ...claim, holderAccountId: claim.holderAccountId };
  }
);

/** Fails when a released claim could not be re-admitted now. */
export const checkReleasedEntryPackClaim = Effect.fn(
  "checkReleasedEntryPackClaim"
)(function* (reservationId: WorkspaceReservationId) {
  const claim = yield* findReleasedEntryPackClaim(reservationId);
  if (claim) yield* checkEntryPackClaim(reservationId, claim);
});

/** Re-admits only the original author, pass and date of a released claim. */
export const reserveReleasedEntryPackClaim = Effect.fn(
  "reserveReleasedEntryPackClaim"
)(function* (reservationId: WorkspaceReservationId) {
  const claim = yield* findReleasedEntryPackClaim(reservationId);
  if (claim) yield* reserveEntryPackClaim(reservationId, claim);
});

export const releaseReservedEntryPackClaim = Effect.fn(
  "releaseReservedEntryPackClaim"
)(function* (reservationId: WorkspaceReservationId) {
  const { db } = yield* WorkspaceTransaction;
  yield* db
    .update(passEntryClaims)
    .set({ status: "released" })
    .where(
      and(
        eq(passEntryClaims.reservationId, reservationId),
        eq(passEntryClaims.status, "reserved")
      )
    );
});

/** A finished pack reopens with the entry; an ended one stays settled. */
const takesEntriesBack = (status: PassStatus) =>
  status === "active" || status === "depleted";

/**
 * Whether cancelling the booking in time would give an entry back. The change
 * that cancels a pack still gives back those of the days after its request.
 */
export const hasReturnableEntry = Effect.fn("hasReturnableEntry")(function* (
  db: WorkspaceDatabaseClient,
  reservationId: WorkspaceReservationId
) {
  const [claim] = yield* db
    .select({
      packStatus: passPurchases.status,
      date: passEntryClaims.date,
      endingSince: passAdministrationChanges.requestedAt,
    })
    .from(passEntryClaims)
    .innerJoin(passPurchases, eq(passPurchases.id, passEntryClaims.passId))
    .leftJoin(
      passAdministrationChanges,
      and(
        eq(passAdministrationChanges.passId, passPurchases.id),
        sql`${passAdministrationChanges.change}->>'_tag' = 'cancel'`,
        pendingPassChange
      )
    )
    .where(
      and(
        eq(passEntryClaims.reservationId, reservationId),
        eq(passEntryClaims.status, "consumed")
      )
    );
  if (!claim) return false;
  return (
    takesEntriesBack(claim.packStatus) ||
    (claim.endingSince !== null &&
      claim.date > getWorkspaceDate(claim.endingSince).toString())
  );
});

/** An entry given back to a pack the holder can still book with. */
export type ReturnedPackEntry = {
  /** The first date the pack no longer covers. */
  readonly validUntil: PlainDate;
};

/**
 * Gives a spent entry back to its pack and reopens a finished one. A
 * withdrawn or cancelled pack gets none: ending the pack already settled what
 * was used and releases its own bookings.
 */
export const returnSpentEntryPackClaim = Effect.fn("returnSpentEntryPackClaim")(
  function* (reservationId: WorkspaceReservationId) {
    const { db } = yield* WorkspaceTransaction;
    const claim = yield* findReservationEntryClaim(db, reservationId);
    if (claim?.status !== "consumed") return null;
    const [pack] = yield* db
      .select({
        status: passPurchases.status,
        validUntil: passPurchases.validUntil,
      })
      .from(passPurchases)
      .where(eq(passPurchases.id, claim.passId))
      .for("no key update");
    if (!(pack && takesEntriesBack(pack.status))) return null;
    const [returned] = yield* db
      .update(passEntryClaims)
      .set({ status: "released" })
      .where(
        and(
          eq(passEntryClaims.reservationId, reservationId),
          eq(passEntryClaims.status, "consumed")
        )
      )
      .returning({ reservationId: passEntryClaims.reservationId });
    if (!returned) return null;
    if (pack.status === "depleted") {
      yield* db
        .update(passPurchases)
        .set({ status: "active" })
        .where(eq(passPurchases.id, claim.passId));
    }
    return { validUntil: pack.validUntil } satisfies ReturnedPackEntry;
  }
);

/** Payment admission and spending serialize with withdrawal on the pack row. */
export const lockEntryPackForPayment = Effect.fn("lockEntryPackForPayment")(
  function* (passId: OrderId) {
    const { db } = yield* WorkspaceTransaction;
    const [pack] = yield* db
      .select({ status: passPurchases.status })
      .from(passPurchases)
      .where(eq(passPurchases.id, passId))
      .for("no key update");
    if (!pack || pack.status === "withdrawn") {
      return yield* new EntryPackUnavailableError({});
    }
  }
);

/** A paid write and the reserved entry it spends commit together. */
export const consumeEntryPackClaim = Effect.fn("consumeEntryPackClaim")(
  function* (reservationId: WorkspaceReservationId) {
    const { db } = yield* WorkspaceTransaction;
    const claim = yield* findReservationEntryClaim(db, reservationId);
    if (claim?.status === "released") {
      return yield* new EntryPackUnavailableError({});
    }
    if (claim?.status !== "reserved") return;
    yield* lockEntryPackForPayment(claim.passId);
    const [consumed] = yield* db
      .update(passEntryClaims)
      .set({ status: "consumed" })
      .where(
        and(
          eq(passEntryClaims.reservationId, reservationId),
          eq(passEntryClaims.status, "reserved")
        )
      )
      .returning({ reservationId: passEntryClaims.reservationId });
    if (!consumed) return yield* new EntryPackUnavailableError({});
    yield* db
      .update(passPurchases)
      .set({ status: "depleted" })
      .where(
        and(
          eq(passPurchases.id, claim.passId),
          eq(passPurchases.status, "active"),
          sql`${passPurchases.entryCount} = (
            select count(*) from ${passEntryClaims}
            where ${passEntryClaims.passId} = ${claim.passId}
              and ${passEntryClaims.status} = 'consumed'
          )`
        )
      );
  }
);

/**
 * Spends a returned entry again for the booking it paid, which has to qualify
 * as a new one does. Whether there was a returned entry to take.
 */
export const retakeReturnedEntryPackClaim = Effect.fn(
  "retakeReturnedEntryPackClaim"
)(function* (reservationId: WorkspaceReservationId) {
  const { db } = yield* WorkspaceTransaction;
  const claim = yield* findReservationEntryClaim(db, reservationId);
  if (claim?.status !== "released") return false;
  yield* reserveReleasedEntryPackClaim(reservationId);
  yield* consumeEntryPackClaim(reservationId);
  return true;
});
