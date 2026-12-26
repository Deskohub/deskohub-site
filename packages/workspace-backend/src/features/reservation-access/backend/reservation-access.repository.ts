import type {
  AlgoPin,
  IgloohomeDeviceId,
  IgloohomePinId,
} from "@deskohub/igloohome";
import { AlgoPinSchema } from "@deskohub/igloohome";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  getReservationAccessName,
  makeReservationAccessName,
  type ReservationAccessGrant,
  type ReservationAccessGrantId,
  type ReservationAccessGrantState,
  type ReservationAccessPinRetirementReason,
  type ReservationAccessUncertaintyCode,
  reservationAccessGrantIdSchema,
  reservationAccessUncertaintyRetirements,
} from "@deskohub/workspace-domain/features/reservation-access/reservation-access";
import { NodeCrypto } from "@effect/platform-node";
import { and, asc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { Context, Data, Effect, Layer, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import {
  WorkspaceDatabase,
  WorkspaceTransaction,
} from "../../../db/database.service";
import { equalsAny } from "../../../db/equals-any";
import {
  reservationAccessGrants,
  reservationAccessPins,
  workspaceReservations,
} from "../../../db/schema";
import {
  type ReadLimitExceededError,
  readLimitSentinel,
  requireWithinReadLimit,
} from "../../../shared/backend/read-limit";
import { isWorkspaceReservationWithdrawnWithDatabase } from "../../reservation/backend/workspace-reservation-lookup";
import { retireCurrentAccessPin } from "./reservation-access-pins";

const reservationAccessGrantSelection = {
  id: reservationAccessGrants.id,
  reservationId: reservationAccessGrants.workspaceReservationId,
  provider: reservationAccessGrants.provider,
  credentialType: reservationAccessGrants.credentialType,
  deviceId: reservationAccessGrants.deviceId,
  state: reservationAccessGrants.state,
  providerCredentialId: reservationAccessGrants.providerCredentialId,
  accessName: reservationAccessGrants.accessName,
  accessStartsAt: reservationAccessGrants.accessStartsAt,
  accessEndsAt: reservationAccessGrants.accessEndsAt,
  provisioningStartedAt: reservationAccessGrants.provisioningStartedAt,
  issuedAt: reservationAccessGrants.issuedAt,
  failedAt: reservationAccessGrants.failedAt,
  failureCode: reservationAccessGrants.failureCode,
  createdAt: reservationAccessGrants.createdAt,
  updatedAt: reservationAccessGrants.updatedAt,
};

/** How a grant claim ended; see `claim`. */
type ReservationAccessClaim = "claimed" | "taken" | "not_issuable";

export class ReservationAccessStorageError extends Data.TaggedError(
  "ReservationAccessStorageError"
)<{
  readonly operation:
    | "claim"
    | "create_pending"
    | "ensure"
    | "load"
    | "lock"
    | "mark_failed"
    | "mark_issued"
    | "mark_uncertain"
    | "reconcile_uncertain"
    | "reopen_for_restoration"
    | "reschedule_issued";
  readonly reservationId?: WorkspaceReservationId;
  readonly message: string;
}> {}

interface ReservationAccessBounds {
  readonly accessStartsAt: Temporal.Instant;
  readonly accessEndsAt: Temporal.Instant;
}

const hasBounds = (bounds: ReservationAccessBounds) =>
  and(
    eq(reservationAccessGrants.accessStartsAt, bounds.accessStartsAt),
    eq(reservationAccessGrants.accessEndsAt, bounds.accessEndsAt)
  );

/** What a new grant targets before its first request. */
interface ReservationAccessTarget extends ReservationAccessBounds {
  readonly reservationId: WorkspaceReservationId;
  readonly deviceId: IgloohomeDeviceId;
}

/**
 * The row of a new `pending` grant. It carries the name its first request
 * will use. A grant created by a deployment that predates stored names has
 * none, and a reset keeps the name of the latest request.
 */
const newPendingGrant = (
  id: ReservationAccessGrantId,
  target: ReservationAccessTarget
) => ({
  id,
  accessName: makeReservationAccessName(id),
  workspaceReservationId: target.reservationId,
  deviceId: target.deviceId,
  state: "pending" as const,
  accessStartsAt: target.accessStartsAt,
  accessEndsAt: target.accessEndsAt,
});

/**
 * A reservation's door-access grant state and access window. The access
 * code, the provider credential id, the device id, the access name and the
 * failure code are not part of it.
 */
export interface ReservationAccessGrantStatus {
  readonly workspaceReservationId: WorkspaceReservationId;
  readonly state: ReservationAccessGrantState;
  /** The same instant as `accessStartsAt`, which the data export names twice. */
  readonly scheduledAccessStartsAt: Temporal.Instant;
  readonly accessStartsAt: Temporal.Instant;
  readonly accessEndsAt: Temporal.Instant;
  readonly issuedAt: Temporal.Instant | null;
}

/**
 * One PIN a reservation was given: the hours the lock accepts it, and when and
 * why Workspace stopped giving it to the reservation. The PIN, its provider
 * credential id, the device id and the access name are not part of it.
 */
export interface ReservationAccessIssuedPin {
  readonly workspaceReservationId: WorkspaceReservationId;
  readonly validFrom: Temporal.Instant;
  readonly validUntil: Temporal.Instant;
  readonly issuedAt: Temporal.Instant;
  readonly retiredAt: Temporal.Instant | null;
  readonly retirementReason: ReservationAccessPinRetirementReason | null;
}

export interface IReservationAccessRepository {
  /**
   * Creates the grant, or resets a retryable one, for a target. An issued
   * grant is reset only when it still holds `replacingIssued`, the bounds of
   * the issued grant the caller read and decided to replace. Callers replace
   * only a grant programmed for other Igloohome hours, so a grant any
   * deployment issued for the requested hours is never reset.
   */
  readonly ensure: (
    input: ReservationAccessTarget & {
      readonly replacingIssued: ReservationAccessBounds | null;
    }
  ) => Effect.Effect<ReservationAccessGrant, ReservationAccessStorageError>;
  readonly findByReservationId: (
    reservationId: WorkspaceReservationId
  ) => Effect.Effect<
    ReservationAccessGrant | null,
    ReservationAccessStorageError
  >;
  /**
   * The grant status of each listed reservation that has a grant, oldest
   * grant first. Callers pass reservation ids they already scoped to one
   * customer; an empty list reads nothing. Fails with
   * `ReadLimitExceededError`, returning no rows, when the reservations have
   * more than `limit` grants together.
   */
  readonly listForReservations: (input: {
    readonly workspaceReservationIds: readonly WorkspaceReservationId[];
    readonly limit: number;
  }) => Effect.Effect<
    readonly ReservationAccessGrantStatus[],
    ReservationAccessStorageError | ReadLimitExceededError
  >;
  /**
   * Every PIN the listed reservations were given, earlier ones included,
   * oldest first. Scoped and bounded like `listForReservations`.
   */
  readonly listIssuedPinsForReservations: (input: {
    readonly workspaceReservationIds: readonly WorkspaceReservationId[];
    readonly limit: number;
  }) => Effect.Effect<
    readonly ReservationAccessIssuedPin[],
    ReservationAccessStorageError | ReadLimitExceededError
  >;
  /**
   * Starts provisioning a `pending` or `failed` grant still at the bounds the
   * request read, while its reservation is confirmed. `taken` when the grant
   * moved on; `not_issuable` when the reservation is no longer confirmed,
   * such as one an administrator is cancelling, or its customer withdrew.
   */
  readonly claim: (input: {
    readonly id: ReservationAccessGrantId;
    readonly reservationId: WorkspaceReservationId;
    readonly accessStartsAt: Temporal.Instant;
    readonly accessEndsAt: Temporal.Instant;
    readonly accessName: string;
    readonly startedAt: Temporal.Instant;
  }) => Effect.Effect<ReservationAccessClaim, ReservationAccessStorageError>;
  /**
   * Stores the PIN a claimed request got and records its hours at the lock.
   * Fails when the grant is no longer provisioning; the PIN exists all the
   * same, so its record is kept as already out of use.
   */
  readonly markIssued: (input: {
    readonly id: ReservationAccessGrantId;
    readonly reservationId: WorkspaceReservationId;
    readonly accessCode: AlgoPin;
    readonly pinId: IgloohomePinId;
    /** The whole hours the lock accepts the PIN. */
    readonly validFrom: Temporal.Instant;
    readonly validUntil: Temporal.Instant;
    readonly issuedAt: Temporal.Instant;
  }) => Effect.Effect<void, ReservationAccessStorageError>;
  readonly markFailed: (input: {
    readonly id: ReservationAccessGrantId;
    readonly reservationId: WorkspaceReservationId;
    readonly failureCode: string;
    readonly failedAt: Temporal.Instant;
  }) => Effect.Effect<void, ReservationAccessStorageError>;
  readonly markUncertain: (input: {
    readonly id: ReservationAccessGrantId;
    readonly reservationId: WorkspaceReservationId;
    readonly failureCode: ReservationAccessUncertaintyCode;
    readonly failedAt: Temporal.Instant;
    readonly expectedIssued?: ReservationAccessBounds &
      Pick<ReservationAccessGrant, "providerCredentialId" | "issuedAt">;
  }) => Effect.Effect<void, ReservationAccessStorageError>;
  /**
   * Records a reservation span that moved within the hours its issued
   * credential covers. Returns null when the grant holds neither span,
   * because a concurrent request moved or reset it.
   */
  readonly rescheduleIssued: (input: {
    readonly id: ReservationAccessGrantId;
    readonly reservationId: WorkspaceReservationId;
    readonly from: ReservationAccessBounds;
    readonly to: ReservationAccessBounds;
    readonly rescheduledAt: Temporal.Instant;
  }) => Effect.Effect<
    ReservationAccessGrant | null,
    ReservationAccessStorageError
  >;
  readonly loadIssuedCode: (input: {
    readonly id: ReservationAccessGrantId;
    readonly reservationId: WorkspaceReservationId;
    readonly accessStartsAt: Temporal.Instant;
    readonly accessEndsAt: Temporal.Instant;
  }) => Effect.Effect<AlgoPin, ReservationAccessStorageError>;
  readonly reconcileUncertain: (input: {
    readonly reservationId: WorkspaceReservationId;
    readonly reconciledAt: Temporal.Instant;
    readonly provisioningStaleBefore: Temporal.Instant;
    readonly stateAfterRemoval?: "expired" | "failed";
  }) => Effect.Effect<ReservationAccessGrant, ReservationAccessStorageError>;
  /** In the caller's transaction: locks the reservation's grant, if it has one. */
  readonly lockForReservation: (
    reservationId: WorkspaceReservationId
  ) => Effect.Effect<
    ReservationAccessGrant | null,
    ReservationAccessStorageError,
    WorkspaceTransaction
  >;
  /**
   * In the caller's transaction: creates a `pending` grant for a reservation
   * that has none. Returns null, writing nothing, when it has one.
   */
  readonly createPending: (
    input: ReservationAccessTarget
  ) => Effect.Effect<
    ReservationAccessGrant | null,
    ReservationAccessStorageError,
    WorkspaceTransaction
  >;
  /**
   * In the caller's transaction: resets an `expired`, `pending` or `failed`
   * grant to a fresh `pending` one without a credential, so normal issuance
   * claims it again. Keeps its access name and bounds; issuance records the
   * reservation's current ones.
   * Returns null, writing nothing, when the grant is in another state.
   */
  readonly reopenForRestoration: (input: {
    readonly id: ReservationAccessGrantId;
    readonly reservationId: WorkspaceReservationId;
    readonly reopenedAt: Temporal.Instant;
  }) => Effect.Effect<
    ReservationAccessGrant | null,
    ReservationAccessStorageError,
    WorkspaceTransaction
  >;
}

export class ReservationAccessRepository extends Context.Service<
  ReservationAccessRepository,
  IReservationAccessRepository
>()("@deskohub-workspace/reservation-access/ReservationAccessRepository") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db, transaction } = yield* WorkspaceDatabase;
      const secureRandom = yield* SecureRandom.SecureRandom;

      const findByReservationId = Effect.fn(
        "ReservationAccessRepository.findByReservationId"
      )(function* (reservationId: WorkspaceReservationId) {
        const [row] = yield* db
          .select(reservationAccessGrantSelection)
          .from(reservationAccessGrants)
          .where(
            eq(reservationAccessGrants.workspaceReservationId, reservationId)
          )
          .limit(1)
          .pipe(
            Effect.mapError(
              () =>
                new ReservationAccessStorageError({
                  operation: "load",
                  reservationId,
                  message: "Reservation access grant could not be loaded.",
                })
            )
          );
        return row ?? null;
      });

      const listForReservations = Effect.fn(
        "ReservationAccessRepository.listForReservations"
      )(function* (input: {
        readonly workspaceReservationIds: readonly WorkspaceReservationId[];
        readonly limit: number;
      }) {
        if (input.workspaceReservationIds.length === 0) return [];
        const rows: readonly ReservationAccessGrantStatus[] = yield* db
          .select({
            workspaceReservationId:
              reservationAccessGrants.workspaceReservationId,
            state: reservationAccessGrants.state,
            scheduledAccessStartsAt: reservationAccessGrants.accessStartsAt,
            accessStartsAt: reservationAccessGrants.accessStartsAt,
            accessEndsAt: reservationAccessGrants.accessEndsAt,
            issuedAt: reservationAccessGrants.issuedAt,
          })
          .from(reservationAccessGrants)
          .where(
            equalsAny(
              reservationAccessGrants.workspaceReservationId,
              input.workspaceReservationIds
            )
          )
          .orderBy(
            asc(reservationAccessGrants.createdAt),
            asc(reservationAccessGrants.id)
          )
          .limit(readLimitSentinel(input.limit))
          .pipe(
            Effect.mapError(
              () =>
                new ReservationAccessStorageError({
                  operation: "load",
                  message: "Reservation access grants could not be loaded.",
                })
            )
          );
        return yield* requireWithinReadLimit(rows, input.limit);
      });

      const listIssuedPinsForReservations = Effect.fn(
        "ReservationAccessRepository.listIssuedPinsForReservations"
      )(function* (input: {
        readonly workspaceReservationIds: readonly WorkspaceReservationId[];
        readonly limit: number;
      }) {
        if (input.workspaceReservationIds.length === 0) return [];
        const rows: readonly ReservationAccessIssuedPin[] = yield* db
          .select({
            workspaceReservationId:
              reservationAccessGrants.workspaceReservationId,
            validFrom: reservationAccessPins.validFrom,
            validUntil: reservationAccessPins.validUntil,
            issuedAt: reservationAccessPins.issuedAt,
            retiredAt: reservationAccessPins.retiredAt,
            retirementReason: reservationAccessPins.retirementReason,
          })
          .from(reservationAccessPins)
          .innerJoin(
            reservationAccessGrants,
            eq(reservationAccessGrants.id, reservationAccessPins.grantId)
          )
          .where(
            equalsAny(
              reservationAccessGrants.workspaceReservationId,
              input.workspaceReservationIds
            )
          )
          .orderBy(
            asc(reservationAccessPins.issuedAt),
            asc(reservationAccessPins.id)
          )
          .limit(readLimitSentinel(input.limit))
          .pipe(
            Effect.mapError(
              () =>
                new ReservationAccessStorageError({
                  operation: "load",
                  message: "Issued reservation PINs could not be loaded.",
                })
            )
          );
        return yield* requireWithinReadLimit(rows, input.limit);
      });

      const generateGrantId = () =>
        secureRandom
          .uuidV7()
          .pipe(Effect.map(reservationAccessGrantIdSchema.make));

      const createPending = Effect.fn(
        "ReservationAccessRepository.createPending"
      )(function* (input: ReservationAccessTarget) {
        const { db } = yield* WorkspaceTransaction;
        const id = yield* generateGrantId();
        const [grant] = yield* db
          .insert(reservationAccessGrants)
          .values(newPendingGrant(id, input))
          .onConflictDoNothing({
            target: reservationAccessGrants.workspaceReservationId,
          })
          .returning(reservationAccessGrantSelection)
          .pipe(
            Effect.mapError(
              () =>
                new ReservationAccessStorageError({
                  operation: "create_pending",
                  reservationId: input.reservationId,
                  message: "Reservation access grant could not be created.",
                })
            )
          );
        return grant ?? null;
      });

      const lockForReservation = Effect.fn(
        "ReservationAccessRepository.lockForReservation"
      )(function* (reservationId: WorkspaceReservationId) {
        const { db } = yield* WorkspaceTransaction;
        const [row] = yield* db
          .select(reservationAccessGrantSelection)
          .from(reservationAccessGrants)
          .where(
            eq(reservationAccessGrants.workspaceReservationId, reservationId)
          )
          .limit(1)
          .for("update")
          .pipe(
            Effect.mapError(
              () =>
                new ReservationAccessStorageError({
                  operation: "lock",
                  reservationId,
                  message: "Reservation access grant could not be locked.",
                })
            )
          );
        return row ?? null;
      });

      const reopenForRestoration = Effect.fn(
        "ReservationAccessRepository.reopenForRestoration"
      )(function* (input: {
        readonly id: ReservationAccessGrantId;
        readonly reservationId: WorkspaceReservationId;
        readonly reopenedAt: Temporal.Instant;
      }) {
        const { db } = yield* WorkspaceTransaction;
        const [grant] = yield* db
          .update(reservationAccessGrants)
          .set({
            state: "pending",
            providerCredentialId: null,
            accessCode: null,
            provisioningStartedAt: null,
            issuedAt: null,
            failedAt: null,
            failureCode: null,
            updatedAt: input.reopenedAt,
          })
          .where(
            and(
              eq(reservationAccessGrants.id, input.id),
              eq(
                reservationAccessGrants.workspaceReservationId,
                input.reservationId
              ),
              inArray(reservationAccessGrants.state, [
                "expired",
                "pending",
                "failed",
              ])
            )
          )
          .returning(reservationAccessGrantSelection)
          .pipe(
            Effect.mapError(
              () =>
                new ReservationAccessStorageError({
                  operation: "reopen_for_restoration",
                  reservationId: input.reservationId,
                  message: "Restored reservation access could not be reopened.",
                })
            )
          );
        return grant ?? null;
      });

      // A schedule change starts a new customer delivery generation, even
      // if an earlier sender has already claimed the old one.
      const reopenAccessDelivery = (
        db: WorkspaceTransaction["Service"]["db"],
        reservationId: WorkspaceReservationId
      ) => {
        const now = Temporal.Now.instant();
        return db
          .update(workspaceReservations)
          .set({
            fulfillmentState: "not_started",
            accessDeliveryRefreshAt: now,
            accessDeliveryRefreshAfterAccepted: sql`${workspaceReservations.accessDeliveryRefreshAfterAccepted} or ${workspaceReservations.activeCustomerEmailDeliveryId} is not null`,
            activeCustomerEmailDeliveryId: null,
            activeCustomerEmailDeliveryLocale: null,
            activeCustomerEmailDeliveryOpenSpaceTables: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(workspaceReservations.id, reservationId),
              eq(workspaceReservations.reservationState, "confirmed"),
              eq(workspaceReservations.paymentState, "paid"),
              isNull(workspaceReservations.passId)
            )
          );
      };

      return ReservationAccessRepository.of({
        findByReservationId,
        listForReservations,
        listIssuedPinsForReservations,
        lockForReservation,
        createPending,
        reopenForRestoration,
        ensure: Effect.fn("ReservationAccessRepository.ensure")(
          function* (input) {
            const id = yield* generateGrantId();
            yield* transaction(
              Effect.gen(function* () {
                const { db } = yield* WorkspaceTransaction;
                const [issued] = input.replacingIssued
                  ? yield* db
                      .select({ id: reservationAccessGrants.id })
                      .from(reservationAccessGrants)
                      .where(
                        and(
                          eq(
                            reservationAccessGrants.workspaceReservationId,
                            input.reservationId
                          ),
                          eq(reservationAccessGrants.state, "issued"),
                          hasBounds(input.replacingIssued)
                        )
                      )
                      .for("update")
                  : [];
                if (issued) {
                  yield* retireCurrentAccessPin({
                    grantId: issued.id,
                    reason: "booking_moved",
                    retiredAt: Temporal.Now.instant(),
                  });
                }
                const [changed] = yield* db
                  .insert(reservationAccessGrants)
                  .values(newPendingGrant(id, input))
                  .onConflictDoUpdate({
                    target: reservationAccessGrants.workspaceReservationId,
                    set: {
                      deviceId: input.deviceId,
                      state: "pending",
                      providerCredentialId: null,
                      accessCode: null,
                      accessStartsAt: input.accessStartsAt,
                      accessEndsAt: input.accessEndsAt,
                      provisioningStartedAt: null,
                      issuedAt: null,
                      failedAt: null,
                      failureCode: null,
                    },
                    // Reset an issued grant only for the moved schedule the
                    // caller read. A request that raced a concurrent issuance or
                    // reschedule must reuse the stored PIN rather than wipe it
                    // and provision a second credential.
                    setWhere: or(
                      inArray(reservationAccessGrants.state, [
                        "pending",
                        "failed",
                      ]),
                      input.replacingIssued
                        ? and(
                            eq(reservationAccessGrants.state, "issued"),
                            hasBounds(input.replacingIssued)
                          )
                        : undefined
                    ),
                  })
                  .returning({ id: reservationAccessGrants.id });
                if (changed && issued) {
                  yield* reopenAccessDelivery(db, input.reservationId);
                }
              })
            ).pipe(
              Effect.mapError(
                () =>
                  new ReservationAccessStorageError({
                    operation: "ensure",
                    reservationId: input.reservationId,
                    message: "Reservation access grant could not be prepared.",
                  })
              )
            );

            const grant = yield* findByReservationId(input.reservationId);
            if (!grant) {
              return yield* new ReservationAccessStorageError({
                operation: "ensure",
                reservationId: input.reservationId,
                message: "Reservation access grant disappeared after creation.",
              });
            }

            const retryableGrantHasDifferentTarget =
              (grant.state === "pending" || grant.state === "failed") &&
              (grant.deviceId !== input.deviceId ||
                !grant.accessStartsAt.equals(input.accessStartsAt) ||
                !grant.accessEndsAt.equals(input.accessEndsAt));
            if (retryableGrantHasDifferentTarget) {
              return yield* new ReservationAccessStorageError({
                operation: "ensure",
                reservationId: input.reservationId,
                message:
                  "Existing reservation access grant has a different target interval.",
              });
            }

            return grant;
          }
        ),
        claim: Effect.fn("ReservationAccessRepository.claim")(
          function* (input) {
            const claim = Effect.gen(function* () {
              const { db } = yield* WorkspaceTransaction;
              // Claim only the exact reservation bounds this request read.
              // A concurrent request may have changed the grant's target.
              const [grant] = yield* db
                .select({ id: reservationAccessGrants.id })
                .from(reservationAccessGrants)
                .where(
                  and(
                    eq(reservationAccessGrants.id, input.id),
                    eq(
                      reservationAccessGrants.workspaceReservationId,
                      input.reservationId
                    ),
                    inArray(reservationAccessGrants.state, [
                      "pending",
                      "failed",
                    ]),
                    eq(
                      reservationAccessGrants.accessStartsAt,
                      input.accessStartsAt
                    ),
                    eq(reservationAccessGrants.accessEndsAt, input.accessEndsAt)
                  )
                )
                .limit(1)
                .for("update");
              if (!grant) return "taken" as const;

              // Every issuance runs on a confirmed reservation. Locking the
              // grant, then the reservation, as an administrator's
              // cancellation claim does, means a cancellation claimed first
              // has moved the reservation on, and one claimed later sees
              // this grant provisioning.
              const [issuable] = yield* db
                .select({ id: workspaceReservations.id })
                .from(workspaceReservations)
                .where(
                  and(
                    eq(workspaceReservations.id, input.reservationId),
                    eq(workspaceReservations.reservationState, "confirmed")
                  )
                )
                .limit(1)
                .for("share");
              // Recording a withdrawal locks the row without moving it, so
              // read the ledger once the lock above is held.
              if (
                !issuable ||
                (yield* isWorkspaceReservationWithdrawnWithDatabase(
                  input.reservationId,
                  db
                ))
              ) {
                return "not_issuable" as const;
              }

              yield* db
                .update(reservationAccessGrants)
                .set({
                  state: "provisioning",
                  accessName: input.accessName,
                  provisioningStartedAt: input.startedAt,
                  failedAt: null,
                  failureCode: null,
                  updatedAt: input.startedAt,
                })
                .where(eq(reservationAccessGrants.id, grant.id));
              return "claimed" as const;
            });
            return yield* transaction(claim).pipe(
              Effect.mapError(
                () =>
                  new ReservationAccessStorageError({
                    operation: "claim",
                    reservationId: input.reservationId,
                    message: "Reservation access grant could not be claimed.",
                  })
              )
            );
          }
        ),
        markIssued: Effect.fn("ReservationAccessRepository.markIssued")(
          function* (input) {
            const stored = yield* transaction(
              Effect.gen(function* () {
                const { db } = yield* WorkspaceTransaction;
                const [grant] = yield* db
                  .select({
                    state: reservationAccessGrants.state,
                    deviceId: reservationAccessGrants.deviceId,
                    accessName: reservationAccessGrants.accessName,
                    reservationId:
                      reservationAccessGrants.workspaceReservationId,
                  })
                  .from(reservationAccessGrants)
                  .where(eq(reservationAccessGrants.id, input.id))
                  .for("update");
                if (!grant) return false;

                // The record goes in before the grant changes, as
                // `retireCurrentAccessPin` explains.
                const inUse = grant.state === "provisioning";
                yield* db.insert(reservationAccessPins).values({
                  grantId: input.id,
                  deviceId: grant.deviceId,
                  providerCredentialId: input.pinId,
                  accessName: getReservationAccessName(grant),
                  validFrom: input.validFrom,
                  validUntil: input.validUntil,
                  issuedAt: input.issuedAt,
                  ...(!inUse && {
                    retiredAt: input.issuedAt,
                    // Only a claimed cancellation expires a grant.
                    retirementReason:
                      grant.state === "expired"
                        ? "booking_cancelled"
                        : "issue_unclear",
                  }),
                });
                if (!inUse) return false;

                yield* db
                  .update(reservationAccessGrants)
                  .set({
                    state: "issued",
                    providerCredentialId: input.pinId,
                    accessCode: input.accessCode,
                    issuedAt: input.issuedAt,
                    failedAt: null,
                    failureCode: null,
                    updatedAt: input.issuedAt,
                  })
                  .where(eq(reservationAccessGrants.id, input.id));
                return true;
              })
            ).pipe(
              Effect.withTracerEnabled(false),
              Effect.mapError(
                () =>
                  new ReservationAccessStorageError({
                    operation: "mark_issued",
                    reservationId: input.reservationId,
                    message: "Issued reservation access could not be stored.",
                  })
              )
            );
            if (!stored) {
              return yield* new ReservationAccessStorageError({
                operation: "mark_issued",
                reservationId: input.reservationId,
                message: "Reservation access grant was not provisioning.",
              });
            }
          }
        ),
        markFailed: Effect.fn("ReservationAccessRepository.markFailed")(
          function* (input) {
            yield* db
              .update(reservationAccessGrants)
              .set({
                state: "failed",
                failedAt: input.failedAt,
                failureCode: input.failureCode,
                updatedAt: input.failedAt,
              })
              .where(
                and(
                  eq(reservationAccessGrants.id, input.id),
                  eq(reservationAccessGrants.state, "provisioning")
                )
              )
              .pipe(
                Effect.mapError(
                  () =>
                    new ReservationAccessStorageError({
                      operation: "mark_failed",
                      reservationId: input.reservationId,
                      message:
                        "Rejected reservation access could not be recorded.",
                    })
                )
              );
          }
        ),
        markUncertain: Effect.fn("ReservationAccessRepository.markUncertain")(
          function* (input) {
            yield* transaction(
              Effect.gen(function* () {
                const { db } = yield* WorkspaceTransaction;
                const [grant] = yield* db
                  .select({ id: reservationAccessGrants.id })
                  .from(reservationAccessGrants)
                  .where(
                    and(
                      eq(reservationAccessGrants.id, input.id),
                      input.expectedIssued
                        ? and(
                            eq(reservationAccessGrants.state, "issued"),
                            hasBounds(input.expectedIssued),
                            sql`${reservationAccessGrants.providerCredentialId} is not distinct from ${input.expectedIssued.providerCredentialId}`,
                            input.expectedIssued.issuedAt === null
                              ? isNull(reservationAccessGrants.issuedAt)
                              : eq(
                                  reservationAccessGrants.issuedAt,
                                  input.expectedIssued.issuedAt
                                )
                          )
                        : or(
                            eq(reservationAccessGrants.state, "issued"),
                            and(
                              eq(reservationAccessGrants.state, "provisioning"),
                              lte(
                                reservationAccessGrants.provisioningStartedAt,
                                input.failedAt
                              )
                            )
                          )
                    )
                  )
                  .for("update");
                if (!grant) return;

                yield* retireCurrentAccessPin({
                  grantId: grant.id,
                  reason:
                    reservationAccessUncertaintyRetirements[input.failureCode],
                  retiredAt: input.failedAt,
                });
                yield* db
                  .update(reservationAccessGrants)
                  .set({
                    state: "uncertain",
                    accessCode: null,
                    failedAt: input.failedAt,
                    failureCode: input.failureCode,
                    updatedAt: input.failedAt,
                  })
                  .where(eq(reservationAccessGrants.id, grant.id));
              })
            ).pipe(
              Effect.mapError(
                () =>
                  new ReservationAccessStorageError({
                    operation: "mark_uncertain",
                    reservationId: input.reservationId,
                    message:
                      "Uncertain reservation access could not be recorded.",
                  })
              )
            );
          }
        ),
        rescheduleIssued: Effect.fn(
          "ReservationAccessRepository.rescheduleIssued"
        )(function* (input) {
          const changed = yield* transaction(
            Effect.gen(function* () {
              const { db } = yield* WorkspaceTransaction;
              const [grant] = yield* db
                .update(reservationAccessGrants)
                .set({
                  accessStartsAt: input.to.accessStartsAt,
                  accessEndsAt: input.to.accessEndsAt,
                  updatedAt: input.rescheduledAt,
                })
                .where(
                  and(
                    eq(reservationAccessGrants.id, input.id),
                    eq(reservationAccessGrants.state, "issued"),
                    hasBounds(input.from)
                  )
                )
                .returning(reservationAccessGrantSelection);
              if (grant) yield* reopenAccessDelivery(db, input.reservationId);
              return grant;
            })
          ).pipe(
            Effect.mapError(
              () =>
                new ReservationAccessStorageError({
                  operation: "reschedule_issued",
                  reservationId: input.reservationId,
                  message:
                    "Rescheduled reservation access could not be recorded.",
                })
            )
          );
          if (changed) return changed;
          const current = yield* findByReservationId(input.reservationId);
          return current?.id === input.id &&
            current.state === "issued" &&
            current.accessStartsAt.equals(input.to.accessStartsAt) &&
            current.accessEndsAt.equals(input.to.accessEndsAt)
            ? current
            : null;
        }),
        reconcileUncertain: Effect.fn(
          "ReservationAccessRepository.reconcileUncertain"
        )(function* (input) {
          const [grant] = yield* db
            .update(reservationAccessGrants)
            .set({
              state: input.stateAfterRemoval ?? "failed",
              providerCredentialId: null,
              provisioningStartedAt: null,
              issuedAt: null,
              failedAt: input.reconciledAt,
              failureCode: "provider_credential_removed",
              updatedAt: input.reconciledAt,
            })
            .where(
              and(
                eq(
                  reservationAccessGrants.workspaceReservationId,
                  input.reservationId
                ),
                or(
                  eq(reservationAccessGrants.state, "uncertain"),
                  input.stateAfterRemoval === "expired"
                    ? and(
                        eq(reservationAccessGrants.state, "failed"),
                        eq(
                          reservationAccessGrants.failureCode,
                          "provider_credential_removed"
                        )
                      )
                    : undefined,
                  and(
                    eq(reservationAccessGrants.state, "provisioning"),
                    lte(
                      reservationAccessGrants.provisioningStartedAt,
                      input.provisioningStaleBefore
                    )
                  )
                )
              )
            )
            .returning(reservationAccessGrantSelection)
            .pipe(
              Effect.mapError(
                () =>
                  new ReservationAccessStorageError({
                    operation: "reconcile_uncertain",
                    reservationId: input.reservationId,
                    message:
                      "Uncertain reservation access could not be reconciled.",
                  })
              )
            );
          if (!grant) {
            return yield* new ReservationAccessStorageError({
              operation: "reconcile_uncertain",
              reservationId: input.reservationId,
              message: "Reservation access is not awaiting reconciliation.",
            });
          }
          return grant;
        }),
        loadIssuedCode: Effect.fn("ReservationAccessRepository.loadIssuedCode")(
          function* (input) {
            const [row] = yield* db
              .select({
                pin: reservationAccessGrants.accessCode,
              })
              .from(reservationAccessGrants)
              // Never disclose a PIN for other exact reservation bounds
              // than the request read and will show.
              .where(
                and(
                  eq(reservationAccessGrants.id, input.id),
                  eq(reservationAccessGrants.state, "issued"),
                  eq(
                    reservationAccessGrants.accessStartsAt,
                    input.accessStartsAt
                  ),
                  eq(reservationAccessGrants.accessEndsAt, input.accessEndsAt)
                )
              )
              .limit(1)
              .pipe(
                Effect.withTracerEnabled(false),
                Effect.mapError(
                  () =>
                    new ReservationAccessStorageError({
                      operation: "load",
                      reservationId: input.reservationId,
                      message:
                        "Reservation access credential could not be loaded.",
                    })
                )
              );
            if (!row) {
              return yield* new ReservationAccessStorageError({
                operation: "load",
                reservationId: input.reservationId,
                message: "Issued reservation access disappeared while loading.",
              });
            }
            return yield* Schema.decodeUnknownEffect(AlgoPinSchema)(
              row.pin
            ).pipe(
              Effect.mapError(
                () =>
                  new ReservationAccessStorageError({
                    operation: "load",
                    reservationId: input.reservationId,
                    message: "Stored reservation access credential is invalid.",
                  })
              )
            );
          }
        ),
      });
    })
  );

  static WithSecureRandom = this.Default.pipe(Layer.provide(NodeCrypto.layer));

  /** The repository over the Workspace database. */
  static Live = this.WithSecureRandom.pipe(
    Layer.provide(WorkspaceDatabase.Default)
  );
}
