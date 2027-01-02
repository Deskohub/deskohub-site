import type { EmailDeliveryId } from "@deskohub/email";
import type { Locale } from "@deskohub/i18n/paraglide/runtime";
import type { InvoiceEmailDeliveryAudience } from "@deskohub/workspace-domain/features/accounting/invoice-email-delivery";
import {
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  not,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Data, Effect, Layer, Schema } from "effect";
import {
  WorkspaceDatabase,
  type WorkspaceDatabaseClient,
} from "../../../../db/database.service";
import {
  paymentRetryDue,
  readNeeds,
  recoveryNeed,
} from "../../../../db/recovery-need";
import { retryDatabaseRead } from "../../../../db/retry-database-read";
import {
  type FulfillmentState,
  invoiceEmailDeliveries,
  invoices,
  type LatePaymentRecoveryState,
  latePaymentRecoveries,
  paymentAttempts,
  type WorkspaceReservationRow,
  workspaceReservations,
} from "../../../../db/schema";
import type { WorkspaceReservationDetailsMalformedError } from "../../../reservation/backend/stored-reservation-details";
import { isWithdrawnReservation } from "../../../reservation/backend/withdrawn-reservation";
import {
  decodeOptionalWorkspaceReservation,
  ensureUpdated,
  type WorkspaceReservation,
  type WorkspaceReservationStateError,
} from "../../../reservation/backend/workspace-reservation.repository";

/** The access delivery generation of the claim the sender is completing. */
export const AccessDeliveryRefresh = Context.Reference<Temporal.Instant | null>(
  "@deskohub-workspace/checkout/AccessDeliveryRefresh",
  { defaultValue: () => null }
);

const matchesAccessDeliveryRefresh = (refreshAt: Temporal.Instant | null) =>
  refreshAt === null
    ? isNull(workspaceReservations.accessDeliveryRefreshAt)
    : eq(workspaceReservations.accessDeliveryRefreshAt, refreshAt);

/**
 * What a completed send records. The first one finishes the booking and
 * closes any refresh it delivered. A later one, of new access details, keeps
 * the finish date and moves its generation's instant to its own completion,
 * which dates the current delivery outcome. So a delivered booking carries a
 * refresh instant only when an earlier delivery finished it.
 */
const completedDelivery = (completedAt: Temporal.Instant) => {
  const at = sql`${completedAt.toString()}::timestamptz`;
  return {
    fulfillmentState: "fulfilled" as const,
    fulfilledAt: sql`coalesce(${workspaceReservations.fulfilledAt}, ${at})`,
    accessDeliveryRefreshAt: sql`case when ${workspaceReservations.fulfilledAt} is not null then ${at} end`,
  };
};

/**
 * A cancellation in progress owns the row by its `updated_at`, so what the
 * customer's send does meanwhile is recorded without moving it.
 */
const recordedSendAt = () =>
  sql`case when ${workspaceReservations.reservationState} = 'cancelling' then ${workspaceReservations.updatedAt} else ${Temporal.Now.instant().toString()}::timestamptz end`;

/** When the current delivery completed; `greatest` skips an unset refresh. */
const currentDeliveryCompletedAt = sql`greatest(${workspaceReservations.fulfilledAt}, ${workspaceReservations.accessDeliveryRefreshAt})`;

export interface PaidFulfillmentProgress
  extends Pick<
    WorkspaceReservationRow,
    "paymentState" | "reservationState" | "fulfillmentState"
  > {
  /** The unrecovered recovery of the active payment attempt, if any. */
  readonly latePaymentRecoveryState: LatePaymentRecoveryState | null;
  /** Its customer withdrew from it, so nothing more is sent. */
  readonly withdrawn: boolean;
}

/** What fulfillment has done for an order so far. */
export interface FulfillmentAchievements {
  readonly fulfillmentState: FulfillmentState | null;
  /** The reservation's invoices, cancelled ones included. */
  readonly invoices: number;
  readonly customerInvoiceEmails: number;
  readonly internalInvoiceEmails: number;
}

/** Stored beside `fulfillmentEmailFailed`, for people reading the record. */
const fulfillmentEmailFailureCode = "fulfillment_email_failed";

const decodeWorkspaceReservationIds = Schema.decodeUnknownEffect(
  Schema.Array(workspaceReservationIdSchema)
);

/**
 * A delivery recording or retention arrived for an email idempotency
 * generation that another writer already closed by recording its accepted
 * send, so the writer must adopt the newer generation instead of touching it.
 */
export class WorkspaceReservationDeliveryGenerationSupersededError extends Data.TaggedError(
  "WorkspaceReservationDeliveryGenerationSupersededError"
)<{
  readonly operation: string;
  readonly reservationId: WorkspaceReservationId;
  readonly expectedActiveCustomerEmailDeliveryId: EmailDeliveryId | null;
  readonly activeCustomerEmailDeliveryId: EmailDeliveryId | null;
}> {}

export type ClaimedPaidFulfillment = WorkspaceReservation & {
  /** The amount recorded on the reservation's latest paid payment attempt, if any. */
  readonly paidAmount?: Money;
};

export interface IFulfillmentLedger {
  readonly claimPaidFulfillment: (input: {
    readonly id: WorkspaceReservationId;
    readonly staleProcessingBefore: Temporal.Instant;
  }) => Effect.Effect<
    ClaimedPaidFulfillment | null,
    EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
  >;
  /**
   * The states that decide whether paid fulfillment can still progress,
   * including the late-payment recovery that blocks its claim, if any.
   */
  readonly findPaidFulfillmentProgress: (
    id: WorkspaceReservationId
  ) => Effect.Effect<PaidFulfillmentProgress | null, EffectDrizzleQueryError>;
  /** Read before and after a run, it shows what the run achieved. */
  readonly readAchievements: (
    id: WorkspaceReservationId
  ) => Effect.Effect<FulfillmentAchievements, EffectDrizzleQueryError>;
  readonly findByActiveCustomerEmailDeliveryId: (
    customerEmailDeliveryId: EmailDeliveryId
  ) => Effect.Effect<
    WorkspaceReservation | null,
    EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
  >;
  readonly retainActiveCustomerEmailDeliveryLocale: (input: {
    readonly id: WorkspaceReservationId;
    readonly locale: Locale;
    readonly expectedActiveCustomerEmailDeliveryId: EmailDeliveryId | null;
  }) => Effect.Effect<Locale | null, EffectDrizzleQueryError>;
  /** Retains the first shared table list used by the active delivery generation. */
  readonly retainActiveCustomerEmailDeliveryOpenSpaceTables: (input: {
    readonly id: WorkspaceReservationId;
    readonly tableNames: string;
    readonly expectedActiveCustomerEmailDeliveryId: EmailDeliveryId | null;
  }) => Effect.Effect<string | null, EffectDrizzleQueryError>;
  readonly markAwaitingCustomerEmailDelivery: (input: {
    readonly id: WorkspaceReservationId;
    readonly customerEmailDeliveryId: EmailDeliveryId;
    readonly expectedActiveCustomerEmailDeliveryId: EmailDeliveryId | null;
  }) => Effect.Effect<
    void,
    | EffectDrizzleQueryError
    | WorkspaceReservationDeliveryGenerationSupersededError
    | WorkspaceReservationStateError
  >;
  /**
   * Completes fulfillment on a delivered report for the active delivery.
   * Returns the order it moved to fulfilled, or null when the fence matched
   * nothing.
   */
  readonly markCustomerEmailDeliveryFulfilled: (input: {
    readonly customerEmailDeliveryId: EmailDeliveryId;
    readonly fulfilledAt: Temporal.Instant;
  }) => Effect.Effect<
    WorkspaceReservation | null,
    EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
  >;
  readonly markCustomerEmailDeliveryFailed: (input: {
    readonly customerEmailDeliveryId: EmailDeliveryId;
    readonly failedAt: Temporal.Instant;
  }) => Effect.Effect<
    WorkspaceReservation | null,
    EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
  >;
  /**
   * Completes fulfillment on provider acceptance. The accepted send replaces
   * any earlier delivery ID, so webhooks for a superseded send cannot match.
   * Fails with `WorkspaceReservationStateError` when the order was not
   * `processing`, so success means this call moved it to fulfilled.
   */
  readonly markFulfilled: (input: {
    readonly id: WorkspaceReservationId;
    readonly fulfilledAt: Temporal.Instant;
    readonly customerEmailDeliveryId: EmailDeliveryId;
  }) => Effect.Effect<
    void,
    EffectDrizzleQueryError | WorkspaceReservationStateError
  >;
  readonly markFulfillmentFailed: (input: {
    readonly id: WorkspaceReservationId;
    readonly failureCode: string;
    /** Only the customer's email failed, so a later delivery completes it. */
    readonly emailFailed: boolean;
    readonly failedAt: Temporal.Instant;
  }) => Effect.Effect<
    void,
    EffectDrizzleQueryError | WorkspaceReservationStateError
  >;
  readonly selectStalledPaidFulfillments: (input: {
    readonly updatedBefore: Temporal.Instant;
    readonly limit: number;
  }) => Effect.Effect<
    readonly WorkspaceReservationId[],
    EffectDrizzleQueryError
  >;
}

/**
 * The persisted progress of paid fulfillment: the claim, the customer
 * confirmation's delivery generations, and the outcomes that settle a run.
 * Internal to the fulfillment module; its state machine is the Fulfillment
 * state in the checkout lifecycle reference.
 *
 * A claim retakes a `processing` run whose `updatedAt` is at or before
 * `staleProcessingBefore`, never an `awaiting_delivery` one or a booking its
 * customer withdrew from. `markFulfilled`
 * and `markFulfillmentFailed` fence on state alone, not on the claim, so a
 * stalled run that was reclaimed can still settle it. Change that only
 * together with the invoice delivery lease's fence.
 *
 * The transitions into fulfilled tell their caller whether they moved the
 * order: `markFulfilled` succeeds only then, and
 * `markCustomerEmailDeliveryFulfilled` returns the moved order or null.
 * Fulfillment completion captures "reservation fulfilled" only after a move,
 * so the event goes out once per transition into fulfilled.
 */
export class FulfillmentLedger extends Context.Service<
  FulfillmentLedger,
  IFulfillmentLedger
>()("FulfillmentLedger") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db } = yield* WorkspaceDatabase;

      return {
        claimPaidFulfillment: Effect.fn(
          "workspaceReservations.claimPaidFulfillment"
        )(function* (input) {
          const [claimed] = yield* db
            .update(workspaceReservations)
            .set({
              fulfillmentState: "processing",
              updatedAt: Temporal.Now.instant(),
            })
            .where(
              and(
                eq(workspaceReservations.id, input.id),
                isNull(workspaceReservations.passId),
                eq(workspaceReservations.paymentState, "paid"),
                inArray(workspaceReservations.reservationState, [
                  "held",
                  "confirmed",
                ]),
                isOutsideLatePaymentRecovery(db),
                not(isWithdrawnReservation),
                or(
                  inArray(workspaceReservations.fulfillmentState, [
                    "not_started",
                    "failed",
                  ]),
                  and(
                    eq(workspaceReservations.fulfillmentState, "processing"),
                    lte(
                      workspaceReservations.updatedAt,
                      input.staleProcessingBefore
                    )
                  )
                )
              )
            )
            .returning();
          const decoded = yield* decodeOptionalWorkspaceReservation(claimed);
          if (!decoded) return null;
          let paidAmountLookupFailed = false;
          const [attempt] = yield* db
            .select({
              amountValue: paymentAttempts.amountValue,
              amountExponent: paymentAttempts.amountExponent,
              currency: paymentAttempts.currency,
            })
            .from(paymentAttempts)
            .where(
              and(
                eq(paymentAttempts.workspaceReservationId, decoded.id),
                eq(paymentAttempts.state, "paid")
              )
            )
            .orderBy(desc(paymentAttempts.updatedAt))
            .limit(1)
            .pipe(
              retryDatabaseRead,
              Effect.tapError((cause) => {
                paidAmountLookupFailed = true;
                return Effect.logWarning(
                  "Paid reservation amount could not be read for staff email",
                  {
                    code: "fulfillment.staff-email.paid-amount-unavailable",
                    reason: "lookup_failed",
                    workspaceReservationId: decoded.id,
                    errorTag: cause._tag,
                  }
                );
              }),
              Effect.orElseSucceed(() => [])
            );
          if (!attempt && !paidAmountLookupFailed) {
            yield* Effect.logWarning(
              "Paid reservation amount was missing for staff email",
              {
                code: "fulfillment.staff-email.paid-amount-unavailable",
                reason: "paid_attempt_missing",
                workspaceReservationId: decoded.id,
              }
            );
          }
          return attempt
            ? {
                ...decoded,
                paidAmount: {
                  value: attempt.amountValue,
                  exponent: attempt.amountExponent,
                  currency: attempt.currency,
                },
              }
            : decoded;
        }),
        findPaidFulfillmentProgress: Effect.fn(
          "workspaceReservations.findPaidFulfillmentProgress"
        )(
          function* (id) {
            const [progress] = yield* db
              .select({
                paymentState: workspaceReservations.paymentState,
                reservationState: workspaceReservations.reservationState,
                fulfillmentState: workspaceReservations.fulfillmentState,
                latePaymentRecoveryState: latePaymentRecoveries.state,
                withdrawn: sql<boolean>`${isWithdrawnReservation}`,
              })
              .from(workspaceReservations)
              .leftJoin(
                latePaymentRecoveries,
                isFulfillmentBlockingLatePaymentRecovery()
              )
              .where(eq(workspaceReservations.id, id))
              .limit(1);
            return progress ?? null;
          },
          (effect, reservationId) =>
            effect.pipe(Effect.annotateLogs({ reservationId }))
        ),
        readAchievements: Effect.fn("workspaceReservations.readAchievements")(
          function* (id) {
            const acceptedFor = (audience: InvoiceEmailDeliveryAudience) =>
              db.$count(
                invoiceEmailDeliveries,
                and(
                  eq(invoiceEmailDeliveries.audience, audience),
                  isNotNull(invoiceEmailDeliveries.acceptedAt),
                  inArray(
                    invoiceEmailDeliveries.invoiceId,
                    db
                      .select({ id: invoices.id })
                      .from(invoices)
                      .where(eq(invoices.workspaceReservationId, id))
                  )
                )
              );
            const [reservation] = yield* db
              .select({
                fulfillmentState: workspaceReservations.fulfillmentState,
              })
              .from(workspaceReservations)
              .where(eq(workspaceReservations.id, id));
            return {
              fulfillmentState: reservation?.fulfillmentState ?? null,
              invoices: yield* db.$count(
                invoices,
                eq(invoices.workspaceReservationId, id)
              ),
              customerInvoiceEmails: yield* acceptedFor("customer"),
              internalInvoiceEmails: yield* acceptedFor("internal"),
            };
          }
        ),
        findByActiveCustomerEmailDeliveryId: Effect.fn(
          "workspaceReservations.findByActiveCustomerEmailDeliveryId"
        )(
          function* (customerEmailDeliveryId) {
            const [reservation] = yield* db
              .select()
              .from(workspaceReservations)
              .where(
                eq(
                  workspaceReservations.activeCustomerEmailDeliveryId,
                  customerEmailDeliveryId
                )
              )
              .limit(1);
            return yield* decodeOptionalWorkspaceReservation(reservation);
          },
          (effect, customerEmailDeliveryId) =>
            effect.pipe(Effect.annotateLogs({ customerEmailDeliveryId }))
        ),
        retainActiveCustomerEmailDeliveryLocale: Effect.fn(
          "workspaceReservations.retainActiveCustomerEmailDeliveryLocale"
        )(function* (input) {
          // Both statements are bound to the claimed delivery generation via
          // its active-delivery marker, so a writer whose generation was
          // recorded (or advanced) while it stalled can neither seed nor
          // borrow another generation's locale slot. Only the first send of a
          // generation may seed the slot, so a later attempt can never
          // overwrite the locale behind an existing idempotency key.
          const refreshAt = yield* AccessDeliveryRefresh;
          const generationStillActive = and(
            matchesAccessDeliveryRefresh(refreshAt),
            input.expectedActiveCustomerEmailDeliveryId === null
              ? isNull(workspaceReservations.activeCustomerEmailDeliveryId)
              : eq(
                  workspaceReservations.activeCustomerEmailDeliveryId,
                  input.expectedActiveCustomerEmailDeliveryId
                )
          );
          // A writer that loses the null-slot race receives the
          // already-retained locale so its send matches the generation.
          const [seeded] = yield* db
            .update(workspaceReservations)
            .set({
              activeCustomerEmailDeliveryLocale: input.locale,
              updatedAt: recordedSendAt(),
            })
            .where(
              and(
                eq(workspaceReservations.id, input.id),
                isNull(workspaceReservations.activeCustomerEmailDeliveryLocale),
                generationStillActive
              )
            )
            .returning({
              locale: workspaceReservations.activeCustomerEmailDeliveryLocale,
            });
          if (seeded) return seeded.locale;
          const [retained] = yield* db
            .select({
              locale: workspaceReservations.activeCustomerEmailDeliveryLocale,
            })
            .from(workspaceReservations)
            .where(
              and(eq(workspaceReservations.id, input.id), generationStillActive)
            )
            .limit(1);
          // Null means the claimed generation is closed: another writer
          // recorded its accepted send between the claim and this retention.
          return retained?.locale ?? null;
        }),
        retainActiveCustomerEmailDeliveryOpenSpaceTables: Effect.fn(
          "workspaceReservations.retainActiveCustomerEmailDeliveryOpenSpaceTables"
        )(function* (input) {
          const refreshAt = yield* AccessDeliveryRefresh;
          const tableNames =
            workspaceReservations.activeCustomerEmailDeliveryOpenSpaceTables;
          const [retained] = yield* db
            .update(workspaceReservations)
            .set({
              activeCustomerEmailDeliveryOpenSpaceTables: sql`coalesce(${tableNames}, ${input.tableNames})`,
              updatedAt: recordedSendAt(),
            })
            .where(
              and(
                eq(workspaceReservations.id, input.id),
                eq(workspaceReservations.paymentState, "paid"),
                eq(workspaceReservations.fulfillmentState, "processing"),
                matchesAccessDeliveryRefresh(refreshAt),
                input.expectedActiveCustomerEmailDeliveryId === null
                  ? isNull(workspaceReservations.activeCustomerEmailDeliveryId)
                  : eq(
                      workspaceReservations.activeCustomerEmailDeliveryId,
                      input.expectedActiveCustomerEmailDeliveryId
                    )
              )
            )
            .returning({ tableNames });
          return retained?.tableNames ?? null;
        }),
        markAwaitingCustomerEmailDelivery: Effect.fn(
          "workspaceReservations.markAwaitingCustomerEmailDelivery"
        )(function* (input) {
          const refreshAt = yield* AccessDeliveryRefresh;
          // The expected prior delivery ID binds the recording to the
          // generation the writer claimed, so a delayed recording from an old
          // generation can never overwrite a newer generation's delivery ID
          // or clear its retained locale.
          const updated = yield* db
            .update(workspaceReservations)
            .set({
              fulfillmentState: "awaiting_delivery",
              activeCustomerEmailDeliveryId: input.customerEmailDeliveryId,
              // Recording the accepted send closes its idempotency generation,
              // so the next generation resolves the current preference again.
              activeCustomerEmailDeliveryLocale: null,
              activeCustomerEmailDeliveryOpenSpaceTables: null,
              updatedAt: recordedSendAt(),
            })
            .where(
              and(
                eq(workspaceReservations.id, input.id),
                eq(workspaceReservations.paymentState, "paid"),
                eq(workspaceReservations.fulfillmentState, "processing"),
                matchesAccessDeliveryRefresh(refreshAt),
                input.expectedActiveCustomerEmailDeliveryId === null
                  ? isNull(workspaceReservations.activeCustomerEmailDeliveryId)
                  : eq(
                      workspaceReservations.activeCustomerEmailDeliveryId,
                      input.expectedActiveCustomerEmailDeliveryId
                    )
              )
            )
            .returning({ id: workspaceReservations.id });
          if (updated.length > 0) return;
          // Distinguish verified generation supersession from other
          // invalid-state failures so callers only treat supersession as a
          // benign no-op.
          const [current] = yield* db
            .select({
              accessDeliveryRefreshAt:
                workspaceReservations.accessDeliveryRefreshAt,
              activeCustomerEmailDeliveryId:
                workspaceReservations.activeCustomerEmailDeliveryId,
            })
            .from(workspaceReservations)
            .where(eq(workspaceReservations.id, input.id))
            .limit(1);
          if (
            current &&
            (current.activeCustomerEmailDeliveryId !==
              input.expectedActiveCustomerEmailDeliveryId ||
              (current.accessDeliveryRefreshAt?.epochNanoseconds ?? null) !==
                (refreshAt?.epochNanoseconds ?? null))
          ) {
            return yield* new WorkspaceReservationDeliveryGenerationSupersededError(
              {
                operation:
                  "workspaceReservations.markAwaitingCustomerEmailDelivery",
                reservationId: input.id,
                expectedActiveCustomerEmailDeliveryId:
                  input.expectedActiveCustomerEmailDeliveryId,
                activeCustomerEmailDeliveryId:
                  current.activeCustomerEmailDeliveryId,
              }
            );
          }
          yield* ensureUpdated(
            updated,
            "workspaceReservations.markAwaitingCustomerEmailDelivery",
            input.id,
            "Only processing paid reservations can await customer email delivery."
          );
        }),
        markCustomerEmailDeliveryFulfilled: Effect.fn(
          "workspaceReservations.markCustomerEmailDeliveryFulfilled"
        )(function* (input) {
          const fulfillmentStillApplies = or(
            eq(workspaceReservations.fulfillmentState, "awaiting_delivery"),
            and(
              eq(workspaceReservations.fulfillmentState, "failed"),
              eq(workspaceReservations.fulfillmentEmailFailed, true),
              sql`${workspaceReservations.fulfillmentFailedAt} is not null`,
              lt(workspaceReservations.fulfillmentFailedAt, input.fulfilledAt)
            )
          );
          const [updated] = yield* db
            .update(workspaceReservations)
            .set({
              ...completedDelivery(input.fulfilledAt),
              // A recovery keeps the failure's time, so a status replay
              // knows the reservation failed before it recovered.
              fulfillmentEmailFailed: false,
              fulfillmentFailureCode: null,
              updatedAt: recordedSendAt(),
            })
            .where(
              and(
                eq(
                  workspaceReservations.activeCustomerEmailDeliveryId,
                  input.customerEmailDeliveryId
                ),
                eq(workspaceReservations.paymentState, "paid"),
                fulfillmentStillApplies
              )
            )
            .returning();
          return yield* decodeOptionalWorkspaceReservation(updated);
        }),
        markCustomerEmailDeliveryFailed: Effect.fn(
          "workspaceReservations.markCustomerEmailDeliveryFailed"
        )(function* (input) {
          const failureStillApplies = or(
            eq(workspaceReservations.fulfillmentState, "awaiting_delivery"),
            and(
              eq(workspaceReservations.fulfillmentState, "fulfilled"),
              sql`${currentDeliveryCompletedAt} < ${input.failedAt.toString()}::timestamptz`
            ),
            and(
              eq(workspaceReservations.fulfillmentState, "failed"),
              eq(workspaceReservations.fulfillmentEmailFailed, true),
              sql`${workspaceReservations.fulfillmentFailedAt} is not null`,
              lt(workspaceReservations.fulfillmentFailedAt, input.failedAt)
            )
          );
          const [updated] = yield* db
            .update(workspaceReservations)
            .set({
              fulfillmentState: "failed",
              // A bounce undoes only a first delivery. Later ones, also those
              // that once overwrote the finish date, leave a refresh instant.
              fulfilledAt: sql`case when ${workspaceReservations.accessDeliveryRefreshAt} is not null then ${workspaceReservations.fulfilledAt} end`,
              fulfillmentFailedAt: input.failedAt,
              fulfillmentEmailFailed: true,
              fulfillmentFailureCode: fulfillmentEmailFailureCode,
              updatedAt: recordedSendAt(),
            })
            .where(
              and(
                eq(
                  workspaceReservations.activeCustomerEmailDeliveryId,
                  input.customerEmailDeliveryId
                ),
                eq(workspaceReservations.paymentState, "paid"),
                failureStillApplies
              )
            )
            .returning();
          return yield* decodeOptionalWorkspaceReservation(updated);
        }),
        markFulfilled: Effect.fn("workspaceReservations.markFulfilled")(
          function* (input) {
            const refreshAt = yield* AccessDeliveryRefresh;
            const updated = yield* db
              .update(workspaceReservations)
              .set({
                ...completedDelivery(input.fulfilledAt),
                activeCustomerEmailDeliveryId: input.customerEmailDeliveryId,
                // Recording the accepted send closes its idempotency generation,
                // so a later recovery resolves the current preference again.
                activeCustomerEmailDeliveryLocale: null,
                activeCustomerEmailDeliveryOpenSpaceTables: null,
                updatedAt: recordedSendAt(),
              })
              .where(
                and(
                  eq(workspaceReservations.id, input.id),
                  eq(workspaceReservations.paymentState, "paid"),
                  eq(workspaceReservations.fulfillmentState, "processing"),
                  matchesAccessDeliveryRefresh(refreshAt)
                )
              )
              .returning({ id: workspaceReservations.id });
            yield* ensureUpdated(
              updated,
              "workspaceReservations.markFulfilled",
              input.id,
              "Only processing paid reservations can be marked fulfilled."
            );
          }
        ),
        markFulfillmentFailed: Effect.fn(
          "workspaceReservations.markFulfillmentFailed"
        )(function* (input) {
          const refreshAt = yield* AccessDeliveryRefresh;
          const updated = yield* db
            .update(workspaceReservations)
            .set({
              fulfillmentState: "failed",
              fulfillmentFailedAt: input.failedAt,
              fulfillmentEmailFailed: input.emailFailed,
              fulfillmentFailureCode: input.failureCode,
              updatedAt: recordedSendAt(),
            })
            .where(
              and(
                eq(workspaceReservations.id, input.id),
                eq(workspaceReservations.paymentState, "paid"),
                eq(workspaceReservations.fulfillmentState, "processing"),
                matchesAccessDeliveryRefresh(refreshAt)
              )
            )
            .returning({ id: workspaceReservations.id });
          yield* ensureUpdated(
            updated,
            "workspaceReservations.markFulfillmentFailed",
            input.id,
            "Only processing paid reservations can be marked fulfillment failed."
          );
        }),
        selectStalledPaidFulfillments: Effect.fn(
          "workspaceReservations.selectStalledPaidFulfillments"
        )(
          function* (input) {
            const rows = yield* db
              .select({ id: workspaceReservations.id })
              .from(workspaceReservations)
              .where(
                and(
                  unfinishedPaidReservation(db),
                  lte(workspaceReservations.updatedAt, input.updatedBefore)
                )
              )
              .orderBy(
                asc(workspaceReservations.updatedAt),
                asc(workspaceReservations.id)
              )
              .limit(input.limit)
              .pipe(retryDatabaseRead);
            // Stored IDs are reservation IDs; one that is not is a defect.
            return yield* decodeWorkspaceReservationIds(
              rows.map(({ id }) => id)
            ).pipe(Effect.orDie);
          },
          (effect, input) => effect.pipe(Effect.annotateLogs(input))
        ),
      } satisfies IFulfillmentLedger;
    })
  );

  static Live = this.Default.pipe(Layer.provide(WorkspaceDatabase.Default));
}

export const stalledAfter = { minutes: 5 };
const unfinishedPaidReservation = (db: WorkspaceDatabaseClient) =>
  and(
    eq(workspaceReservations.paymentState, "paid"),
    inArray(workspaceReservations.reservationState, ["held", "confirmed"]),
    inArray(workspaceReservations.fulfillmentState, [
      "not_started",
      "processing",
    ]),

    isOutsideLatePaymentRecovery(db),
    not(isWithdrawnReservation)
  );

export const nextPaidFulfillment = Effect.fn("nextPaidFulfillment")(function* (
  now: Temporal.Instant
) {
  const { db } = yield* WorkspaceDatabase;
  return yield* readNeeds(
    db
      .select(
        recoveryNeed(
          now,
          paymentRetryDue(
            workspaceReservations.updatedAt,
            workspaceReservations.paidAt,
            stalledAfter.minutes
          ),
          workspaceReservations.paidAt
        )
      )
      .from(workspaceReservations)
      .where(unfinishedPaidReservation(db))
  );
});

// A paid reservation whose active attempt is under late-payment
// recovery is fulfilled by that recovery, not by paid fulfillment.
const isFulfillmentBlockingLatePaymentRecovery = () =>
  and(
    eq(latePaymentRecoveries.workspaceReservationId, workspaceReservations.id),
    eq(
      latePaymentRecoveries.paymentAttemptId,
      workspaceReservations.activePaymentAttemptId
    ),
    ne(latePaymentRecoveries.state, "recovered")
  );
const isOutsideLatePaymentRecovery = (db: WorkspaceDatabaseClient) =>
  notExists(
    db
      .select({
        paymentAttemptId: latePaymentRecoveries.paymentAttemptId,
      })
      .from(latePaymentRecoveries)
      .where(isFulfillmentBlockingLatePaymentRecovery())
  );
