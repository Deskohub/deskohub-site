import {
  type DotyposReservationBooking,
  type DotyposReservationId,
  DotyposService,
  type RestoreCancelledReservationResult,
} from "@deskohub/dotypos";
import { baseLocale } from "@deskohub/i18n/locale-registry";
import type { AdministrationReservationPaymentFactsType } from "@deskohub/workspace-admin-api";
import type { AdministrationVerdict } from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import type { AdministrationActor } from "@deskohub/workspace-domain/features/administrators/administration-source";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { getTouchedWorkspaceDateBounds } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import {
  getRestoredReservationAccess,
  type RestoredReservationAccess,
} from "@deskohub/workspace-domain/features/reservation-access/reservation-access";
import { formatMoney } from "@deskohub/workspace-domain/shared/money/money";
import { getPlainDatesBetween } from "@deskohub/workspace-domain/shared/utils/temporal";
import { eq } from "drizzle-orm";
import {
  Cause,
  Context,
  Data,
  Effect,
  Layer,
  Match,
  Option,
  Predicate,
  Result,
} from "effect";
import {
  WorkspaceDatabase,
  WorkspaceTransaction,
} from "../../db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import { passEntryClaims, passPurchases } from "../../db/schema";
import { WorkspaceLockSections } from "../../db/workspace-locks";
import { retractCancellationEvent } from "../../shared/backend/customer-events/customer-event-retraction";
import { AccountingDocumentSnapshots } from "../accounting/accounting-document-snapshots";
import { WorkspaceReservationEmailService } from "../checkout/backend/fulfillment/workspace-reservation-email.service";
import { PaymentRefundService } from "../checkout/backend/payment/payment-refund.service";
import { getRestorationBooking } from "../checkout/backend/reservation/restoration-booking";
import { WorkspaceTableAssignmentService } from "../checkout/backend/reservation/workspace-table-assignment.service";
import {
  checkReleasedEntryPackClaim,
  retakeReturnedEntryPackClaim,
} from "../passes/backend/entry-pack-redemption";
import { decodeBookedReservation } from "../reservation/backend/booked-reservation";
import { retookReturnedEntry } from "../reservation/backend/dotypos-cancellation";
import {
  type ReservationAuditAttempt,
  startReservationAudit,
} from "../reservation/backend/reservation-audit";
import {
  isConfirmedRestorePayment,
  readReservationPaymentAmounts,
} from "../reservation/backend/reservation-payment-facts";
import type { ReservationRecord } from "../reservation/backend/reservation-record";
import {
  type WorkspaceReservation,
  WorkspaceReservationRepository,
  type WorkspaceReservationSessionTakenError,
} from "../reservation/backend/workspace-reservation.repository";
import {
  getDotyposReservationAccessTiming,
  type WorkspaceReservationDetails,
  WorkspaceReservationService,
} from "../reservation/backend/workspace-reservation.service";
import { isRestorationEmailOwed } from "../reservation/owed-restoration-email";
import { ReservationAccessService } from "../reservation-access/backend/reservation-access.service";
import { requireCheckedBooking } from "./checked-booking";
import {
  ReservationAdministrationError,
  type ReservationRestorationFailureReason,
} from "./reservation-administration-error";
import { requireConfirmedFacts } from "./reservation-facts-version";
import {
  getRestorationRefund,
  type RestorationRefundAttempt,
  type RestorationRefundedPayment,
} from "./reservation-restoration-refund";
import { canRestoreReservation } from "./reservation-status";

export type ReservationRestorationInput = {
  readonly actor: AdministrationActor;
  readonly reservationId: WorkspaceReservationId;
  /** The administrator saw the recorded refund and restores anyway. */
  readonly acknowledgeRefundedPayment: boolean;
  /**
   * Tell the customer, when they were told about the cancellation. For a
   * reservation already restored, sends the email still owed.
   */
  readonly sendRestorationEmail: boolean;
  /** For a reservation already restored: end its owed email unsent. */
  readonly declineOwedRestorationEmail?: boolean;
  /**
   * The `factsVersion` of the customer, product, time and money the
   * administrator saw. Released `dhw` binaries omit it.
   */
  readonly confirmedFactsVersion?: string;
};

/** The booking's money staff confirmed; null for a caller that confirmed none. */
type ConfirmedAmounts =
  | AdministrationReservationPaymentFactsType["amounts"]
  | null;

export type ReservationRestorationResult = {
  /** `already_confirmed`: an earlier restore already finished; only what it still owes was done. */
  readonly outcome: "restored" | "already_confirmed";
  /**
   * `not_available`: no cancellation email was recorded, so the customer isn't
   * told about the restore either. `failed`: the email stays owed, and a rerun
   * of the restore sends or declines it.
   */
  readonly email: "not_requested" | "sent" | "failed" | "not_available";
  /** `failed`: the restore stands, and the administration access retry issues the code. */
  readonly access: "issued" | "failed" | "not_needed";
};

/** A restore's result, and what it changed for the administrator's record. */
export type ReservationRestorationOutcome = {
  readonly result: ReservationRestorationResult;
  readonly verdict: AdministrationVerdict;
};

interface IReservationRestorationService {
  /**
   * Confirms an administrator-cancelled reservation again: Dotypos first,
   * then the reservation, its awaited refunds and its cancellation event in
   * one transaction, then fresh door access and the customer's email. On a
   * reservation already restored it settles only the email still owed.
   */
  readonly restore: (
    input: ReservationRestorationInput
  ) => Effect.Effect<
    ReservationRestorationOutcome,
    ReservationAdministrationError
  >;
}

/**
 * The restore's reservation write lost to a concurrent change of the
 * reservation, so its transaction rolled back.
 */
class RestorationRecordChanged extends Data.TaggedError(
  "RestorationRecordChanged"
)<{
  readonly reservationId: WorkspaceReservationId;
}> {}

/** Why the restore's transaction rolled back after its Dotypos write. */
type FinalizeRefusal =
  | ReservationAdministrationError
  | RestorationRecordChanged
  | WorkspaceReservationSessionTakenError;

/** The reservation as the restore reread it after its rollback, or why it couldn't. */
type RereadReservation = Result.Result<
  WorkspaceReservation,
  ReservationAdministrationError
>;

/** The cancellation a restore undoes. */
type RestorableCancellation = {
  readonly cancelledAt: Temporal.Instant;
  readonly dotyposReservationId: DotyposReservationId;
};

/** The span the restored reservation holds, early setup included, which its door code covers. */
type HeldSpan = {
  readonly reservedFrom: Temporal.Instant;
  readonly reservedUntil: Temporal.Instant;
};

/** Door access a restore can go ahead with. */
type RestorableAccess = Exclude<RestoredReservationAccess, "uncertain">;

const isRestorableAccess = (
  plan: RestoredReservationAccess
): plan is RestorableAccess => plan !== "uncertain";

/**
 * How the restore's write ended: it recorded the restore with the access
 * plan it committed, or found that an earlier restore already finished.
 */
type RestorationRecording = Data.TaggedEnum<{
  Recorded: {
    readonly accessPlan: RestorableAccess;
    /** The booking took back the Entry pack entry its cancellation returned. */
    readonly entryRetaken: boolean;
  };
  AlreadyRestored: Record<never, never>;
}>;

const RestorationRecording = Data.taggedEnum<RestorationRecording>();

const alreadyConfirmed = (
  email: ReservationRestorationResult["email"],
  verdict: AdministrationVerdict
): ReservationRestorationOutcome => ({
  result: { outcome: "already_confirmed", email, access: "not_needed" },
  verdict,
});

const nothingDone = alreadyConfirmed("not_requested", "unchanged");

export class ReservationRestorationService extends Context.Service<
  ReservationRestorationService,
  IReservationRestorationService
>()("@deskohub-workspace/administration/ReservationRestorationService") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const access = yield* ReservationAccessService;
      const accountingSnapshots = yield* AccountingDocumentSnapshots;
      const { db, transaction } = yield* WorkspaceDatabase;
      const advisoryLock = yield* WorkspaceDatabaseAdvisoryLock;
      const dotypos = yield* DotyposService;
      const emails = yield* WorkspaceReservationEmailService;
      const refunds = yield* PaymentRefundService;
      const reservations = yield* WorkspaceReservationRepository;
      const reservationDetails = yield* WorkspaceReservationService;
      const tables = yield* WorkspaceTableAssignmentService;

      const loadReservation = (id: WorkspaceReservationId) =>
        reservations.findById(id).pipe(
          Effect.mapError((cause) =>
            restorationError("details_unavailable", cause)
          ),
          Effect.filterOrFail(Predicate.isNotNull, () =>
            restorationError("not_found")
          )
        );

      const readRestorablePackFunding = Effect.fn("readRestorablePackFunding")(
        function* (id: WorkspaceReservationId) {
          const [funding] = yield* db
            .select({
              passId: passPurchases.id,
              passStatus: passPurchases.status,
              claimStatus: passEntryClaims.status,
            })
            .from(passEntryClaims)
            .innerJoin(
              passPurchases,
              eq(passPurchases.id, passEntryClaims.passId)
            )
            .where(eq(passEntryClaims.reservationId, id))
            .pipe(
              Effect.mapError((cause) =>
                restorationError("details_unavailable", cause)
              )
            );
          if (
            funding &&
            (funding.claimStatus === "reserved" ||
              funding.passStatus === "cancelled" ||
              funding.passStatus === "withdrawn" ||
              funding.passStatus === "void")
          ) {
            return yield* restorationError("invalid_state");
          }
          return funding?.passId;
        }
      );

      /**
       * Refuses, before Dotypos is asked, a restore whose returned Entry pack
       * entry can't pay for the day again. The restore's record takes it.
       */
      const requireReturnedEntryAvailable = (id: WorkspaceReservationId) =>
        transaction(checkReleasedEntryPackClaim(id)).pipe(
          Effect.mapError((cause) =>
            restorationError(
              cause._tag === "EntryPackUnavailableError"
                ? "entry_unavailable"
                : "details_unavailable",
              cause
            )
          )
        );

      /** Whether another reservation of the checkout session is active. */
      const hasActiveSuccessor = (reservation: WorkspaceReservation) =>
        reservations
          .findCurrentByCheckoutSessionKey(reservation.checkoutSessionKey)
          .pipe(
            Effect.mapError((cause) =>
              restorationError("details_unavailable", cause)
            ),
            Effect.map(
              (successor) =>
                successor !== null && successor.id !== reservation.id
            )
          );

      /**
       * The cancellation a restore undoes, or why the reservation can't be
       * restored as Workspace records it. Every fact is checked again under
       * the restore's locks.
       */
      const getRestorableCancellation = ({
        reservation,
      }: {
        readonly reservation: WorkspaceReservation;
      }) =>
        Effect.succeed(reservation).pipe(
          Effect.filterOrFail(
            ({ reservationState }) => reservationState !== "cancelling",
            () => restorationError("cancellation_in_progress")
          ),
          Effect.filterOrFail(
            ({ reservationState }) => reservationState === "cancelled",
            () => restorationError("invalid_state")
          ),
          Effect.flatMap(hasActiveSuccessor),
          Effect.flatMap((successorActive) =>
            Option.match(
              findRestorableCancellation(reservation, successorActive),
              {
                onNone: () =>
                  Effect.fail(
                    restorationError(
                      successorActive ? "superseded" : "invalid_state"
                    )
                  ),
                onSome: Effect.succeed,
              }
            )
          )
        );

      /**
       * The cancellation a restore undid on a confirmed reservation, or
       * invalid_state for one that was never cancelled.
       */
      const getUndoneCancellation = ({
        reservation: { dotyposReservationId, id },
      }: {
        readonly reservation: WorkspaceReservation;
      }) =>
        reservations.findLastCancelledAt(id).pipe(
          Effect.mapError((cause) =>
            restorationError("details_unavailable", cause)
          ),
          Effect.flatMap((cancelledAt) =>
            cancelledAt && dotyposReservationId
              ? Effect.succeed({ cancelledAt, dotyposReservationId })
              : Effect.fail(restorationError("invalid_state"))
          )
        );

      /**
       * The booking this restore is checked against and acts on, read once:
       * its customer, table, time and seats in Dotypos.
       */
      const readCheckedBooking = ({
        reservation,
      }: {
        readonly reservation: WorkspaceReservation;
      }) =>
        reservationDetails.getReservation(reservation.id).pipe(
          Effect.mapError((cause) => {
            if (cause.errorCode !== "dotypos_reservation_load_failed") {
              return restorationError("details_unavailable", cause);
            }
            return restorationError(
              Cause.isNoSuchElementError(cause.cause)
                ? "changed_in_dotypos"
                : "dotypos_failed",
              cause
            );
          })
        );

      /** The reservation as Dotypos holds it now, read past every cache. */
      const readDotyposReservation = (
        dotyposReservationId: DotyposReservationId
      ) =>
        dotypos
          .getReservationWithoutCustomer(dotyposReservationId)
          .pipe(
            Effect.mapError((cause) =>
              restorationError(
                cause._tag === "DotyposRejected" && cause.reason === "not-found"
                  ? "changed_in_dotypos"
                  : "dotypos_failed",
                cause
              )
            )
          );

      const getBooking = ({
        reservation,
        record,
      }: {
        readonly reservation: WorkspaceReservation;
        readonly record: ReservationRecord;
      }) =>
        getRestorationBooking({ reservation, record }).pipe(
          Effect.provideService(
            AccountingDocumentSnapshots,
            accountingSnapshots
          ),
          Effect.mapError((cause) =>
            restorationError(
              cause._tag === "RestorationBookingChanged"
                ? "changed_in_dotypos"
                : "details_unavailable",
              cause
            )
          )
        );

      const getHeldSpan = ({
        reservation,
        record,
      }: {
        readonly reservation: WorkspaceReservation;
        readonly record: ReservationRecord;
      }) =>
        getDotyposReservationAccessTiming({
          reservationId: reservation.id,
          reservation: decodeBookedReservation(
            record,
            reservation.reservationDetails
          ),
        }).pipe(
          Effect.mapError((cause) =>
            restorationError("details_unavailable", cause)
          )
        );

      /**
       * The undone cancellation of a reservation whose restore already
       * finished: Workspace confirmed it, and Dotypos holds it confirmed for
       * its customer. Its table or time may have moved since.
       */
      const requireFinishedRestore = (input: {
        readonly reservation: WorkspaceReservation;
      }) =>
        getUndoneCancellation(input).pipe(
          Effect.tap(({ dotyposReservationId }) =>
            readDotyposReservation(dotyposReservationId).pipe(
              Effect.filterOrFail(
                ({ _customerId, status }) =>
                  status === "CONFIRMED" &&
                  _customerId === input.reservation.dotyposCustomerId,
                () => restorationError("changed_in_dotypos")
              )
            )
          )
        );

      const planRestoredAccess = ({
        reservation,
        span,
        now,
      }: {
        readonly reservation: WorkspaceReservation;
        readonly span: HeldSpan;
        readonly now: Temporal.Instant;
      }) =>
        access.loadGrant(reservation.id).pipe(
          Effect.mapError((cause) =>
            restorationError("details_unavailable", cause)
          ),
          Effect.map((grant) => getRestoredReservationAccess(grant, span, now)),
          Effect.filterOrFail(isRestorableAccess, () =>
            restorationError("access_uncertain")
          )
        );

      const checkRefunds = ({
        reservation,
        acknowledgeRefundedPayment,
      }: {
        readonly reservation: WorkspaceReservation;
        readonly acknowledgeRefundedPayment: boolean;
      }) =>
        refunds.reconcileReservationRefunds(reservation.id).pipe(
          Effect.mapError((cause) =>
            restorationError("refund_check_failed", cause)
          ),
          Effect.flatMap((attempts) =>
            requireRefundAcknowledgement({
              attempts,
              acknowledgeRefundedPayment,
            })
          )
        );

      /**
       * Refuses a booking that isn't what staff confirmed any more. Returns
       * the confirmed money, which the restore's record checks once more; null
       * for a caller that confirmed none.
       */
      const checkConfirmedFacts = ({
        checked,
        confirmedFactsVersion,
        reservation,
      }: {
        readonly checked: WorkspaceReservationDetails;
        readonly confirmedFactsVersion?: string;
        readonly reservation: WorkspaceReservation;
      }): Effect.Effect<ConfirmedAmounts, ReservationAdministrationError> =>
        confirmedFactsVersion
          ? requireConfirmedFacts(db, {
              checked,
              confirmedFactsVersion,
              payment: {
                bookedDay: null,
                dotyposCancellation: null,
                reservation,
              },
            }).pipe(
              Effect.mapError((cause) =>
                cause._tag === "ConfirmedFactsChanged"
                  ? restorationError("confirmation_stale")
                  : restorationError("details_unavailable", cause)
              )
            )
          : Effect.succeed(null);

      /** Refuses a restore whose table someone else booked since. */
      const requireTableAvailable = ({
        reservation,
        record,
        accessPlan,
      }: {
        readonly reservation: WorkspaceReservation;
        readonly record: ReservationRecord;
        readonly accessPlan: RestorableAccess;
      }) =>
        Match.value(accessPlan).pipe(
          // An ended reservation holds nothing anyone could book.
          Match.when("not_needed", () => Effect.void),
          Match.when("issue", () =>
            tables
              .getAssignedTableAvailability({
                reservation: record,
                kind: reservation.reservationDetails.kind,
              })
              .pipe(
                Effect.mapError((cause) =>
                  restorationError("dotypos_failed", cause)
                ),
                Effect.filterOrFail(
                  (availability) => availability !== "unavailable",
                  () => restorationError("table_unavailable")
                ),
                Effect.asVoid
              )
          ),
          Match.exhaustive
        );

      const restoreInDotypos = ({
        cancellation,
        checked,
        expectedBooking,
      }: {
        readonly cancellation: RestorableCancellation;
        readonly checked: WorkspaceReservationDetails;
        readonly expectedBooking: DotyposReservationBooking;
      }) =>
        dotypos
          .restoreCancelledReservation({
            reservationId: cancellation.dotyposReservationId,
            expectedBooking,
            check: (live) => requireCheckedBooking(dotypos, checked, live),
          })
          .pipe(
            Effect.mapError((cause) => {
              if (cause._tag === "CheckedBookingChanged") {
                return restorationError("confirmation_stale", cause);
              }
              return restorationError(
                cause._tag === "DotyposReservationNotRestorable" ||
                  (cause._tag === "DotyposRejected" &&
                    cause.reason === "not-found")
                  ? "changed_in_dotypos"
                  : "dotypos_failed",
                cause
              );
            })
          );

      const prepareAccess = (input: {
        readonly reservationId: WorkspaceReservationId;
        readonly reservedFrom: Temporal.Instant;
        readonly reservedUntil: Temporal.Instant;
        readonly now: Temporal.Instant;
      }) =>
        access.prepareRestoredAccess(input).pipe(
          Effect.mapError((cause) => restorationError("record_failed", cause)),
          Effect.filterOrFail(isRestorableAccess, () =>
            restorationError("access_uncertain")
          )
        );

      /** Confirms the reservation while it is still the cancellation the restore read. */
      const confirmReservation = ({
        audit,
        reservationId,
        cancelledAt,
        sendRestorationEmail,
        now,
      }: {
        readonly audit: ReservationAuditAttempt;
        readonly reservationId: WorkspaceReservationId;
        readonly cancelledAt: Temporal.Instant;
        readonly sendRestorationEmail: boolean;
        readonly now: Temporal.Instant;
      }) =>
        reservations
          .markAdministrationRestored({
            audit,
            id: reservationId,
            cancelledAt,
            restoredAt: now,
            restorationEmailOwed: sendRestorationEmail,
          })
          .pipe(
            Effect.catchTags({
              EffectDrizzleQueryError: (cause) =>
                Effect.fail(restorationError("record_failed", cause)),
              WorkspaceReservationDetailsMalformedError: (cause) =>
                Effect.fail(restorationError("record_failed", cause)),
            }),
            Effect.filterOrFail(
              Predicate.isNotNull,
              () => new RestorationRecordChanged({ reservationId })
            )
          );

      const retractCancellation = ({
        reservationId,
        cancelledAt,
        now,
      }: {
        readonly reservationId: WorkspaceReservationId;
        readonly cancelledAt: Temporal.Instant;
        readonly now: Temporal.Instant;
      }) =>
        retractCancellationEvent({ reservationId, cancelledAt, at: now }).pipe(
          // The planner withdraws the cancellation's automation runs;
          // the restore only records how the event stood.
          Effect.tap((retraction) =>
            Effect.logInfo("The restore settled the cancellation event.").pipe(
              Effect.annotateLogs({ retraction })
            )
          ),
          Effect.mapError((cause) => restorationError("record_failed", cause))
        );

      /**
       * Records the restore in one transaction, after Dotypos confirmed the
       * reservation again: locks and plans its access grant, confirms the
       * reservation, takes back a returned Entry pack entry, checks the
       * refunds Nexi recorded since, and retracts the cancellation's event.
       */
      const recordRestoration = (input: {
        readonly audit: ReservationAuditAttempt;
        readonly reservationId: WorkspaceReservationId;
        readonly cancelledAt: Temporal.Instant;
        readonly reservedFrom: Temporal.Instant;
        readonly reservedUntil: Temporal.Instant;
        readonly acknowledgeRefundedPayment: boolean;
        readonly confirmedAmounts: ConfirmedAmounts;
        readonly sendRestorationEmail: boolean;
        readonly now: Temporal.Instant;
      }) =>
        transaction(
          Effect.succeed(input).pipe(
            Effect.tap(({ reservationId }) =>
              readRestorablePackFunding(reservationId)
            ),
            Effect.bind("accessPlan", prepareAccess),
            Effect.bind("restored", confirmReservation),
            Effect.bind("entryRetaken", ({ reservationId }) =>
              retakeReturnedEntryPackClaim(reservationId)
            ),
            Effect.tap(({ restored, acknowledgeRefundedPayment }) =>
              requireRefundAcknowledgement({
                attempts: restored.paymentAttempts,
                acknowledgeRefundedPayment,
              })
            ),
            Effect.tap(({ restored, confirmedAmounts }) =>
              requireConfirmedPayment(restored.reservation, confirmedAmounts)
            ),
            Effect.tap(retractCancellation),
            Effect.map(({ accessPlan, entryRetaken }) =>
              RestorationRecording.Recorded({ accessPlan, entryRetaken })
            )
          )
        ).pipe(
          Effect.catchTags({
            EffectDrizzleQueryError: (cause) =>
              Effect.fail(restorationError("record_failed", cause)),
            SqlError: (cause) =>
              Effect.fail(restorationError("record_failed", cause)),
            EntryPackUnavailableError: (cause) =>
              Effect.fail(restorationError("entry_unavailable", cause)),
          })
        );

      /**
       * A reread reservation a concurrent restore finished, which the
       * replay checks confirm Dotypos holds: the restore reports it as
       * already confirmed instead of its own refusal.
       */
      const findFinishedRestore = (
        reread: RereadReservation
      ): Effect.Effect<Option.Option<RestorableCancellation>> =>
        Option.match(
          Option.filter(
            Result.getSuccess(reread),
            ({ reservationState }) => reservationState === "confirmed"
          ),
          {
            onNone: () => Effect.succeedNone,
            onSome: (reservation) =>
              Effect.option(requireFinishedRestore({ reservation })),
          }
        );

      /**
       * Whether the reread reservation is still the cancellation the restore
       * read, and nothing else can have confirmed it in Dotypos since, so the
       * confirmation there is this restore's own write. For a superseded
       * reservation that takes another active one of its checkout session. A
       * restore without its entry still holds the pack's lock, which every
       * restore of the booking takes.
       */
      const isOwnWriteLeft = ({
        refusal,
        reread,
        cancellation,
      }: {
        readonly refusal: FinalizeRefusal;
        readonly reread: RereadReservation;
        readonly cancellation: RestorableCancellation;
      }) =>
        Option.match(
          Option.filter(
            Result.getSuccess(reread),
            ({ reservationState, reservationCancelledAt }) =>
              reservationState === "cancelled" &&
              reservationCancelledAt?.equals(cancellation.cancelledAt) === true
          ),
          {
            onNone: () => Effect.succeed(false),
            onSome: (reservation) =>
              isEntryRefusal(refusal)
                ? Effect.succeed(true)
                : hasActiveSuccessor(reservation).pipe(
                    Effect.orElseSucceed(() => false)
                  ),
          }
        );

      /**
       * Cancels this restore's own Dotypos write again after another
       * reservation took the checkout session or the Entry pack entry, so
       * Dotypos holds only what is booked. A confirmation the restore found
       * already made isn't its own to undo. Whether it compensated.
       */
      const compensateTakenRestore = ({
        dotyposRestore,
        cancellation,
        refusal,
        reread,
      }: {
        readonly dotyposRestore: RestoreCancelledReservationResult;
        readonly cancellation: RestorableCancellation;
        readonly refusal: FinalizeRefusal;
        readonly reread: RereadReservation;
      }) =>
        Match.valueTags(dotyposRestore, {
          AlreadyConfirmed: () => Effect.succeed(false),
          Restored: () =>
            isOwnWriteLeft({ refusal, reread, cancellation }).pipe(
              Effect.flatMap((ownWriteLeft) =>
                ownWriteLeft
                  ? dotypos
                      .cancelReservation(cancellation.dotyposReservationId)
                      .pipe(
                        Effect.catch((cancelCause) =>
                          Effect.logError(
                            "A refused restore left its reservation confirmed in Dotypos while Workspace keeps it cancelled; an operator must cancel it in Dotypos.",
                            cancelCause
                          )
                        ),
                        Effect.as(true)
                      )
                  : Effect.succeed(false)
              )
            ),
        });

      /** The refusal a rolled-back restore reports, given the reservation as it was reread. */
      const getFinalizeRefusal = ({
        refusal,
        reread,
      }: {
        readonly refusal: FinalizeRefusal;
        readonly reread: RereadReservation;
      }) =>
        Match.valueTags(refusal, {
          ReservationAdministrationError: (error) => Effect.succeed(error),
          WorkspaceReservationSessionTakenError: (cause) =>
            Effect.succeed(restorationError("superseded", cause)),
          // The reservation write lost to another change: refused as the
          // reservation now stands.
          RestorationRecordChanged: () =>
            Effect.fromResult(reread).pipe(
              Effect.flatMap((reservation) =>
                getRestorableCancellation({ reservation })
              ),
              Effect.andThen(Effect.fail(restorationError("invalid_state"))),
              Effect.flip
            ),
        });

      /**
       * Refuses a restore after its Dotypos write. Dotypos then holds the
       * reservation CONFIRMED while Workspace keeps it cancelled, unless a
       * restore that lost its place cancelled its own write again, so that mismatch
       * is logged for an operator.
       */
      const refuseRestoration = (input: {
        readonly cancellation: RestorableCancellation;
        readonly dotyposRestore: RestoreCancelledReservationResult;
        readonly refusal: FinalizeRefusal;
        readonly reread: RereadReservation;
      }) =>
        Effect.all({
          error: getFinalizeRefusal(input),
          compensated:
            input.refusal._tag === "WorkspaceReservationSessionTakenError" ||
            isEntryRefusal(input.refusal)
              ? compensateTakenRestore(input)
              : Effect.succeed(false),
        }).pipe(
          Effect.tap(({ error, compensated }) =>
            compensated
              ? Effect.void
              : Effect.logError(
                  "A refused restore leaves Dotypos confirmed, Workspace cancelled; an operator must reconcile the reservation."
                ).pipe(Effect.annotateLogs({ reason: error.reason }))
          ),
          Effect.flatMap(({ error }) => Effect.fail(error))
        );

      /**
       * Settles a restore whose transaction rolled back after Dotypos
       * confirmed the reservation: it rereads the reservation, reports one
       * a concurrent restore finished as already confirmed, and refuses
       * anything else.
       */
      const settleRefusedRestoration = (input: {
        readonly reservation: WorkspaceReservation;
        readonly cancellation: RestorableCancellation;
        readonly dotyposRestore: RestoreCancelledReservationResult;
        readonly refusal: FinalizeRefusal;
      }) =>
        Effect.result(loadReservation(input.reservation.id)).pipe(
          Effect.flatMap((reread) =>
            findFinishedRestore(reread).pipe(
              Effect.flatMap(
                Option.match({
                  onSome: () =>
                    Effect.succeed(RestorationRecording.AlreadyRestored()),
                  onNone: () => refuseRestoration({ ...input, reread }),
                })
              )
            )
          ),
          Effect.annotateLogs({
            reservationId: input.reservation.id,
            dotyposReservationId: input.cancellation.dotyposReservationId,
          })
        );

      const finalizeRestoration = ({
        audit,
        reservation,
        cancellation,
        span,
        acknowledgeRefundedPayment,
        confirmedAmounts,
        sendRestorationEmail,
        now,
        dotyposRestore,
      }: {
        readonly audit: ReservationAuditAttempt;
        readonly reservation: WorkspaceReservation;
        readonly cancellation: RestorableCancellation;
        readonly span: HeldSpan;
        readonly acknowledgeRefundedPayment: boolean;
        readonly confirmedAmounts: ConfirmedAmounts;
        readonly sendRestorationEmail: boolean;
        readonly now: Temporal.Instant;
        readonly dotyposRestore: RestoreCancelledReservationResult;
      }) =>
        recordRestoration({
          audit,
          reservationId: reservation.id,
          cancelledAt: cancellation.cancelledAt,
          reservedFrom: span.reservedFrom,
          reservedUntil: span.reservedUntil,
          acknowledgeRefundedPayment,
          confirmedAmounts,
          sendRestorationEmail,
          now,
        }).pipe(
          Effect.catch((refusal) =>
            settleRefusedRestoration({
              reservation,
              cancellation,
              dotyposRestore,
              refusal,
            })
          )
        );

      /**
       * Confirms the booking in Dotypos and records it, once it is still what
       * staff confirmed. The money of a booking another restore finished while
       * this one waited differs too, so that one is reported as restored.
       */
      const confirmInDotypos = (
        input: Parameters<typeof checkConfirmedFacts>[0] &
          Parameters<typeof restoreInDotypos>[0] &
          Omit<
            Parameters<typeof finalizeRestoration>[0],
            "confirmedAmounts" | "dotyposRestore"
          >
      ) =>
        checkConfirmedFacts(input).pipe(
          Effect.matchEffect({
            onFailure: (error) =>
              error.reason === "confirmation_stale"
                ? Effect.result(loadReservation(input.reservation.id)).pipe(
                    Effect.flatMap(findFinishedRestore),
                    Effect.flatMap(
                      Option.match({
                        onNone: () => Effect.fail(error),
                        onSome: () =>
                          Effect.succeed(
                            RestorationRecording.AlreadyRestored()
                          ),
                      })
                    )
                  )
                : Effect.fail(error),
            onSuccess: (confirmedAmounts) =>
              restoreInDotypos(input).pipe(
                Effect.flatMap((dotyposRestore) =>
                  finalizeRestoration({
                    ...input,
                    confirmedAmounts,
                    dotyposRestore,
                  })
                )
              ),
          })
        );

      const issueAccess = ({
        reservation,
        span,
        accessPlan,
      }: {
        readonly reservation: WorkspaceReservation;
        readonly span: HeldSpan;
        readonly accessPlan: RestorableAccess;
      }) =>
        Match.value(accessPlan).pipe(
          Match.when("issue", () =>
            access.issueRestoredAccess({
              reservationId: reservation.id,
              reservedFrom: span.reservedFrom,
              reservedUntil: span.reservedUntil,
            })
          ),
          Match.when("not_needed", () => Effect.succeed("not_needed" as const)),
          Match.exhaustive
        );

      /**
       * Tells the customer about the restore and records it. The email went
       * out either way, so a failed record only logs and the email stays owed.
       * The provider recognises a repeat by its key for 24 hours, and its
       * delivery report settles the lost record
       * (`restorationEmailDeliveryReports`).
       */
      const sendOwedRestorationEmail = ({
        details,
        reservationId,
        cancellationEmailSentAt,
        cancelledAt,
        accessReissued,
        entryRetaken,
      }: {
        /** The booking the restore acted on; absent, it is read again now. */
        readonly details?: WorkspaceReservationDetails;
        readonly reservationId: WorkspaceReservationId;
        readonly cancellationEmailSentAt: Temporal.Instant;
        readonly cancelledAt: Temporal.Instant;
        readonly accessReissued: boolean;
        readonly entryRetaken: boolean;
      }) =>
        (details
          ? Effect.succeed(details)
          : reservationDetails.getReservation(reservationId)
        ).pipe(
          Effect.flatMap((reservation) =>
            emails.sendRestorationEmail({
              reservation,
              cancelledAt,
              accessReissued,
              entryRetaken,
            })
          ),
          Effect.tap(() =>
            reservations
              .settleOwedRestorationEmail({
                id: reservationId,
                cancellationEmailSentAt,
              })
              .pipe(
                Effect.catch((cause) =>
                  Effect.logWarning(
                    "The sent restoration email could not be recorded, so it still shows as owed.",
                    cause
                  )
                )
              )
          ),
          Effect.as("sent" as const),
          Effect.catch((cause) =>
            Effect.logWarning(
              "The restoration email could not be sent, so it is still owed.",
              cause
            ).pipe(Effect.as("failed" as const))
          )
        );

      const sendRestorationEmail = (input: {
        readonly details: WorkspaceReservationDetails;
        readonly reservation: WorkspaceReservation;
        readonly cancelledAt: Temporal.Instant;
        readonly send: boolean;
        readonly accessReissued: boolean;
        readonly entryRetaken: boolean;
      }) => {
        const { reservation, send, ...email } = input;
        const { cancellationEmailSentAt } = reservation;
        if (!send) return Effect.succeed("not_requested" as const);
        if (!cancellationEmailSentAt) {
          return Effect.succeed("not_available" as const);
        }
        return sendOwedRestorationEmail({
          ...email,
          reservationId: reservation.id,
          cancellationEmailSentAt,
        });
      };

      /**
       * What the email of an earlier restore says about its door code and
       * Entry pack entry, read again now.
       */
      const readOwedEmailFacts = ({
        reservationId,
        cancelledAt,
        now,
      }: {
        readonly reservationId: WorkspaceReservationId;
        readonly cancelledAt: Temporal.Instant;
        readonly now: Temporal.Instant;
      }) =>
        Effect.all({
          accessReissued: access
            .loadGrant(reservationId)
            .pipe(
              Effect.map(
                (grant) =>
                  grant?.state === "issued" &&
                  Temporal.Instant.compare(grant.accessEndsAt, now) > 0
              )
            ),
          entryRetaken: retookReturnedEntry(db, { cancelledAt, reservationId }),
        }).pipe(
          Effect.mapError((cause) =>
            restorationError("details_unavailable", cause)
          )
        );

      /**
       * A retried restore whose restore already finished: sends the
       * restoration email still owed, or records that staff declined it, and
       * otherwise reports the restore without acting again.
       */
      const settleRestoredReservation = Effect.fnUntraced(function* ({
        reservation,
        sendRestorationEmail: send,
        declineOwedRestorationEmail: decline,
        now,
      }: ReservationRestorationInput & {
        readonly reservation: WorkspaceReservation;
        readonly now: Temporal.Instant;
      }) {
        const { cancelledAt } = yield* requireFinishedRestore({ reservation });
        if (!isRestorationEmailOwed(reservation)) return nothingDone;
        const { cancellationEmailSentAt, id: reservationId } = reservation;
        if (!(send || decline)) return nothingDone;
        if (!send) {
          const declined = yield* reservations
            .settleOwedRestorationEmail({
              id: reservationId,
              cancellationEmailSentAt,
            })
            .pipe(
              Effect.mapError((cause) =>
                restorationError("record_failed", cause)
              )
            );
          return declined
            ? alreadyConfirmed("not_requested", "changed")
            : nothingDone;
        }
        const email = yield* sendOwedRestorationEmail({
          ...(yield* readOwedEmailFacts({ reservationId, cancelledAt, now })),
          reservationId,
          cancellationEmailSentAt,
          cancelledAt,
        });
        return alreadyConfirmed(
          email,
          email === "sent" ? "changed" : { failed: "RestorationEmailNotSent" }
        );
      });

      /** Issues the restored reservation's access and tells its customer, once the restore is recorded. */
      const completeRestoration = (input: {
        readonly checked: WorkspaceReservationDetails;
        readonly reservation: WorkspaceReservation;
        readonly cancellation: RestorableCancellation;
        readonly span: HeldSpan;
        readonly accessPlan: RestorableAccess;
        readonly entryRetaken: boolean;
        readonly sendRestorationEmail: boolean;
      }) =>
        Effect.succeed(input).pipe(
          Effect.bind("accessOutcome", issueAccess),
          Effect.bind("email", ({ reservation, cancellation, accessOutcome }) =>
            sendRestorationEmail({
              details: input.checked,
              reservation,
              cancelledAt: cancellation.cancelledAt,
              send: input.sendRestorationEmail,
              accessReissued: accessOutcome === "issued",
              entryRetaken: input.entryRetaken,
            })
          ),
          Effect.map(
            ({ email, accessOutcome }): ReservationRestorationOutcome => ({
              result: { outcome: "restored", email, access: accessOutcome },
              verdict: "changed",
            })
          )
        );

      const restoreCancelledReservation = (
        input: ReservationRestorationInput & {
          readonly reservation: WorkspaceReservation;
          readonly now: Temporal.Instant;
        }
      ) =>
        Effect.succeed(input).pipe(
          Effect.bind("packId", ({ reservation }) =>
            readRestorablePackFunding(reservation.id)
          ),
          Effect.bind("cancellation", getRestorableCancellation),
          Effect.bind("checked", readCheckedBooking),
          Effect.filterOrFail(
            ({ checked }) => checked.providerStatus !== "NEW",
            () => restorationError("changed_in_dotypos")
          ),
          Effect.let("record", ({ checked }) => checked.booking),
          Effect.bind("expectedBooking", getBooking),
          Effect.bind("span", getHeldSpan),
          Effect.bind("accessPlan", planRestoredAccess),
          Effect.tap(checkRefunds),
          Effect.flatMap((restoration) => {
            const performRestore = Effect.succeed(restoration).pipe(
              Effect.tap(({ reservation }) =>
                readRestorablePackFunding(reservation.id).pipe(
                  Effect.flatMap((packId) =>
                    packId
                      ? requireReturnedEntryAvailable(reservation.id)
                      : Effect.void
                  )
                )
              ),
              Effect.tap(requireTableAvailable),
              Effect.bind("audit", ({ actor }) => startReservationAudit(actor)),
              Effect.bind("recording", confirmInDotypos)
            );
            const restore = restoration.packId
              ? performRestore.pipe(
                  WorkspaceLockSections.passPurchaseFulfillment(
                    restoration.packId
                  ),
                  Effect.provideService(
                    WorkspaceDatabaseAdvisoryLock,
                    advisoryLock
                  ),
                  Effect.catchTag("SqlError", (cause) =>
                    restorationError("dotypos_failed", cause)
                  )
                )
              : performRestore;
            if (restoration.accessPlan === "not_needed") return restore;

            const { first, last } = getTouchedWorkspaceDateBounds({
              startsAt: restoration.span.reservedFrom,
              endsAt: restoration.span.reservedUntil,
            });
            return restore.pipe(
              WorkspaceLockSections.reservationCapacity(
                getPlainDatesBetween(first, last)
              ),
              Effect.provideService(
                WorkspaceDatabaseAdvisoryLock,
                advisoryLock
              ),
              Effect.catchTag("SqlError", (cause) =>
                restorationError("dotypos_failed", cause)
              )
            );
          }),
          Effect.flatMap((restoration) =>
            Match.valueTags(restoration.recording, {
              Recorded: ({ accessPlan, entryRetaken }) =>
                completeRestoration({
                  ...restoration,
                  accessPlan,
                  entryRetaken,
                }),
              AlreadyRestored: () => Effect.succeed(nothingDone),
            })
          )
        );

      return {
        restore: Effect.fn("ReservationRestorationService.restore")((input) =>
          Effect.succeed(input).pipe(
            Effect.bind("now", () => Effect.sync(() => Temporal.Now.instant())),
            Effect.bind("reservation", ({ reservationId }) =>
              loadReservation(reservationId)
            ),
            Effect.flatMap((restoration) =>
              Match.value(restoration.reservation.reservationState).pipe(
                Match.when("confirmed", () =>
                  settleRestoredReservation(restoration)
                ),
                Match.orElse(() => restoreCancelledReservation(restoration))
              )
            )
          )
        ),
      } satisfies IReservationRestorationService;
    })
  );
}

/** The cancellation of a reservation a restore may undo, as Workspace records it. */
const findRestorableCancellation = (
  reservation: WorkspaceReservation,
  hasActiveSuccessor: boolean
): Option.Option<RestorableCancellation> => {
  const { dotyposReservationId, reservationCancelledAt } = reservation;
  return !reservation.passId &&
    canRestoreReservation(reservation, { hasActiveSuccessor }) &&
    dotyposReservationId !== null &&
    reservationCancelledAt !== null
    ? Option.some({ cancelledAt: reservationCancelledAt, dotyposReservationId })
    : Option.none();
};

/** Whether the booking's returned Entry pack entry can't pay for it again. */
const isEntryRefusal = (refusal: FinalizeRefusal) =>
  refusal._tag === "ReservationAdministrationError" &&
  refusal.reason === "entry_unavailable";

const restorationErrorCodes = {
  not_found: "not_found",
  invalid_state: "not_restorable",
  cancellation_in_progress: "not_restorable",
  superseded: "not_restorable",
  refund_acknowledgement_required: "not_restorable",
  confirmation_stale: "not_restorable",
  table_unavailable: "not_restorable",
  entry_unavailable: "not_restorable",
  changed_in_dotypos: "not_restorable",
  access_uncertain: "not_restorable",
  refund_check_failed: "restoration_failed",
  dotypos_failed: "restoration_failed",
  details_unavailable: "restoration_failed",
  record_failed: "restoration_failed",
} as const satisfies Record<
  ReservationRestorationFailureReason,
  ReservationAdministrationError["code"]
>;

type RestorationRefusalReason = Exclude<
  ReservationRestorationFailureReason,
  "refund_acknowledgement_required"
>;

const restorationErrorMessages = {
  not_found: "The reservation was not found.",
  invalid_state: "The reservation cannot be restored in its current state.",
  cancellation_in_progress:
    "The reservation is still being cancelled. Try again after the cancellation finishes.",
  superseded:
    "Another reservation of the same checkout replaced this one, so it cannot be restored.",
  confirmation_stale:
    "The reservation or its payment changed since the restore was confirmed. Refresh and review its customer, product, time and amounts again.",
  table_unavailable:
    "The reservation's table is no longer free for its time, so it cannot be restored.",
  entry_unavailable:
    "The reservation's Entry pack can no longer pay for its day, so it cannot be restored.",
  changed_in_dotypos:
    "Dotypos no longer holds the cancelled booking, so the reservation cannot be restored.",
  access_uncertain:
    "The reservation's door access must be reconciled before it can be restored.",
  refund_check_failed: "The reservation's refunds could not be checked.",
  dotypos_failed: "Dotypos could not restore the reservation.",
  details_unavailable: "The reservation details could not be loaded.",
  record_failed: "The restored reservation could not be recorded.",
} satisfies Record<RestorationRefusalReason, string>;

const restorationError = (reason: RestorationRefusalReason, cause?: unknown) =>
  new ReservationAdministrationError({
    code: restorationErrorCodes[reason],
    reason,
    message: restorationErrorMessages[reason],
    ...(cause !== undefined && { cause }),
  });

/** Refuses a restore of a refunded payment until the administrator acknowledges the refund. */
const requireRefundAcknowledgement = ({
  attempts,
  acknowledgeRefundedPayment,
}: {
  readonly attempts: readonly RestorationRefundAttempt[];
  readonly acknowledgeRefundedPayment: boolean;
}) =>
  Option.fromNullishOr(getRestorationRefund(attempts).refundedPayment).pipe(
    Option.filter(() => !acknowledgeRefundedPayment),
    Option.match({
      onNone: () => Effect.void,
      onSome: (refundedPayment) =>
        Effect.fail(refundAcknowledgementRequired(refundedPayment)),
    })
  );

/**
 * Refuses a restore whose money changed after staff confirmed it, by what its
 * own transaction leaves paid and owed.
 */
const requireConfirmedPayment = Effect.fnUntraced(function* (
  reservation: WorkspaceReservation,
  confirmed: ConfirmedAmounts
) {
  if (!confirmed) return;
  const { db } = yield* WorkspaceTransaction;
  const left = yield* readReservationPaymentAmounts(db, reservation, {
    cancelled: true,
  });
  if (!isConfirmedRestorePayment(confirmed, left)) {
    return yield* restorationError("confirmation_stale");
  }
});

const refundAcknowledgementRequired = (
  refundedPayment: RestorationRefundedPayment
) =>
  new ReservationAdministrationError({
    code: restorationErrorCodes.refund_acknowledgement_required,
    reason: "refund_acknowledgement_required",
    refundedPayment,
    message: `A refund of ${formatMoney(refundedPayment.amount, baseLocale)} is recorded for this reservation (${refundedPayment.coverage} refund). Acknowledge the refunded payment to restore it.`,
  });
