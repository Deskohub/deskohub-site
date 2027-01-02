import { DotyposService } from "@deskohub/dotypos";
import type { AdministrationReservationAuditPage } from "@deskohub/workspace-admin-api";
import type { InvoiceNoticeSummary } from "@deskohub/workspace-domain/features/accounting/invoice-cancellation";
import type { InvoiceId } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import {
  type AdministrationVerdict,
  reportVerdict,
} from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import type { AdministrationActor } from "@deskohub/workspace-domain/features/administrators/administration-source";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import type { PlainDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Context, Effect, Layer, Option, Result } from "effect";
import {
  WorkspaceDatabase,
  WorkspaceTransaction,
} from "../../db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import {
  type DatabaseQueryError,
  isDatabaseQueryError,
} from "../../db/sql-constraint";
import { WorkspaceDotyposLayer } from "../../shared/backend/config/dotypos.config";
import { ReportedWorkspaceEmail } from "../../shared/backend/config/reported-email.config";
import { inheritedLayer } from "../../shared/backend/inherited-layer";
import { servicePerOperation } from "../../shared/backend/service-per-operation";
import { CustomerEmailLocaleService } from "../account/backend/customer-email-locale.service";
import { AccountingDocumentSnapshots } from "../accounting/accounting-document-snapshots";
import { AccountingSnapshotKeyService } from "../accounting/accounting-snapshot-key.service";
import { ReservationInvoiceService } from "../accounting/backend/reservation-invoice.service";
import {
  InvoiceCancellationService,
  type ReservationInvoiceRecording,
} from "../accounting/invoice-cancellation.service";
import {
  isInvoiceReplacedOnRestoration,
  readReservationInvoiceStanding,
} from "../accounting/reservation-invoice-standing";
import { WorkspaceCheckoutNetworkDetailsService } from "../checkout/backend/fulfillment/network-details.service";
import { PaidFulfillmentQueueService } from "../checkout/backend/fulfillment/paid-fulfillment-queue.service";
import { PaidFulfillmentQueueService as PaidFulfillmentQueuePublication } from "../checkout/backend/fulfillment/paid-fulfillment-queue-publication";
import { WorkspaceReservationEmailService } from "../checkout/backend/fulfillment/workspace-reservation-email.service";
import { PaymentRefundService } from "../checkout/backend/payment/payment-refund.service";
import { WorkspaceTableAssignmentService } from "../checkout/backend/reservation/workspace-table-assignment.service";
import { WorkspaceFeatureFlagService } from "../feature-flags/backend/workspace-feature-flag.service";
import type { ReturnedPackEntry } from "../passes/backend/entry-pack-redemption";
import {
  asksCancelledInTime,
  isByEndOfDay,
} from "../reservation/backend/dotypos-cancellation";
import { startReservationAudit } from "../reservation/backend/reservation-audit";
import {
  confirmationStale,
  ReservationCancellation,
  ReservationCancellationError,
  type ReservationCancellationFailureReason,
  type ReservationCancellationSteps,
} from "../reservation/backend/reservation-cancellation.service";
import { SeatingMapReleaseGate } from "../reservation/backend/seating-map-release-gate";
import {
  type WorkspaceReservation,
  WorkspaceReservationRepository,
} from "../reservation/backend/workspace-reservation.repository";
import {
  type WorkspaceReservationDetails,
  WorkspaceReservationService,
} from "../reservation/backend/workspace-reservation.service";
import { isFulfilledReservation } from "../reservation/fulfilled-reservation";
import { ReservationAccessService } from "../reservation-access/backend/reservation-access.service";
import { ReservationInvitations } from "../reservation-invitees/backend/reservation-invitations.service";
import { readCancellationRefundOutcome } from "./cancellation-refund-outcome";
import { ReservationAdministrationError } from "./reservation-administration-error";
import { readReservationAudit } from "./reservation-audit-read";
import {
  recordOperatorCancellation,
  recordOperatorCancellationClaim,
  recordOperatorCancellationFailure,
} from "./reservation-cancellation-record";
import { requireConfirmedFacts } from "./reservation-facts-version";
import {
  type ReservationRestorationInput,
  type ReservationRestorationResult,
  ReservationRestorationService,
} from "./reservation-restoration.service";

/** The reservation's invoice, cancelled with it. */
type ReservationInvoiceCancellation = {
  readonly outcome: "cancelled" | "already_cancelled";
  readonly invoiceId: InvoiceId;
  readonly invoiceNumber: string;
  readonly correctiveDocumentNumber: string;
  readonly notices: InvoiceNoticeSummary;
};

type ReservationCancellationResult = {
  readonly outcome: "cancelled" | "already_cancelled";
  readonly email: "not_requested" | "sent" | "failed";
  /** `null` when the reservation had no live invoice to cancel. */
  readonly invoice: ReservationInvoiceCancellation | null;
};

/**
 * The new invoice a restore issues for the one cancelled with the
 * reservation, or for the one the cancellation kept from being issued.
 * Issuing or sending it can fail after the restore committed; the restore
 * stands. `retrying`: the paid-fulfillment queue retries it.
 * `failed`: nothing retries it on its own; the customer's post-order page
 * offers the invoice (or resends an issued one), and a rerun of the restore
 * issues one still owed. `not_issued`: the cancelled invoice could not be
 * opened, so none issues.
 */
type ReservationRestorationInvoice = {
  readonly outcome: "issued" | "retrying" | "failed" | "not_issued";
  /** Set once the new invoice exists, even when sending it failed. */
  readonly invoiceId: InvoiceId | null;
  readonly invoiceNumber: string | null;
};

export type ReservationAdministrationRestorationResult =
  ReservationRestorationResult & {
    /** `null` when no invoice was owed. */
    readonly invoice: ReservationRestorationInvoice | null;
  };

// Existing callers import the error from here.
export { ReservationAdministrationError } from "./reservation-administration-error";

/**
 * The invoice consequences the operator saw before confirming. Callers that
 * predate invoice cancellation (released `dhw` binaries) omit them, and the
 * check is skipped.
 */
type ReservationCancellationConfirmedConsequences = {
  /** The reservation's live invoice is cancelled with it. */
  readonly invoice: boolean;
  /** The customer is emailed a cancellation notice for that invoice. */
  readonly customerNotice: boolean;
};

/** The cancellation in Dotypos that staff saw and are finishing. */
type SeenDotyposCancellation = {
  /** The booking's Dotypos version staff saw; any later change refuses. */
  readonly bookingUpdatedAt: string | null;
  /** Staff's answer when Workspace first saw it after the booked day. */
  readonly cancelledInTime?: boolean;
};

export type ReservationCancellationInput = {
  readonly actor: AdministrationActor;
  /**
   * Finishes a cancellation made in Dotypos, and only that: a booking Dotypos
   * holds again is refused. Released `dhw` binaries omit it.
   */
  readonly dotyposCancellation?: SeenDotyposCancellation;
  readonly confirmedConsequences?: ReservationCancellationConfirmedConsequences;
  /**
   * The `factsVersion` of the customer, product, time and money staff saw.
   * Released `dhw` binaries omit it.
   */
  readonly confirmedFactsVersion?: string;
  readonly force?: boolean;
  /** The pass change that cancels the booking settles its Entry pack entry. */
  readonly isEntrySettledByPassChange?: boolean;
  /** Optional Prague calendar date for the invoice credit note when cancelling through invoice administration. */
  readonly invoiceEventDate?: PlainDate;
  readonly reservationId: WorkspaceReservationId;
  readonly sendCancellationEmail: boolean;
};

/**
 * What reissuing the restored reservation's invoice did. An invoice that
 * exists now was issued, whatever happened to its email.
 */
const restoredInvoiceVerdict = (
  invoice: ReservationRestorationInvoice | null
): AdministrationVerdict => {
  if (!invoice) return "unchanged";
  if (invoice.invoiceId) return "changed";
  return invoice.outcome === "retrying"
    ? "pending"
    : { failed: "RestoredInvoiceNotIssued" };
};

/**
 * What a restore did. On a reservation already restored, only the email and
 * the invoice it still owed count: one of them done is a change, though the
 * other stays owed.
 */
const restoreVerdict = (
  email: AdministrationVerdict,
  invoice: AdministrationVerdict
): AdministrationVerdict => {
  const verdicts = [email, invoice];
  return (
    verdicts.find((verdict) => verdict === "changed") ??
    verdicts.find((verdict) => verdict === "pending") ??
    verdicts.find((verdict) => verdict !== "unchanged") ??
    "unchanged"
  );
};

interface IReservationAdministrationService {
  readonly readAudit: (
    input: Parameters<typeof readReservationAudit>[0]
  ) => Effect.Effect<
    AdministrationReservationAuditPage | null,
    DatabaseQueryError
  >;
  readonly cancel: (
    input: ReservationCancellationInput
  ) => Effect.Effect<
    ReservationCancellationResult,
    ReservationAdministrationError
  >;
  readonly restore: (
    input: ReservationRestorationInput
  ) => Effect.Effect<
    ReservationAdministrationRestorationResult,
    ReservationAdministrationError
  >;
}

export class ReservationAdministrationService extends Context.Service<
  ReservationAdministrationService,
  IReservationAdministrationService
>()("@deskohub-workspace/administration/ReservationAdministrationService") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db, transaction } = yield* WorkspaceDatabase;
      const cancellations = yield* ReservationCancellation;
      const dotypos = yield* DotyposService;
      const emails = yield* WorkspaceReservationEmailService;
      const invoiceCancellation = yield* InvoiceCancellationService;
      const reservations = yield* WorkspaceReservationRepository;
      const restoration = yield* ReservationRestorationService;
      const reservationInvoices = yield* ReservationInvoiceService;
      const paidFulfillment = yield* PaidFulfillmentQueueService;

      /**
       * Checks a cancellation already made in Dotypos before Workspace
       * finishes it. Reads the booking again, because Workspace won't write to
       * Dotypos: a restore since `details` were read would go unnoticed. That
       * leaves only the moment between this read and the claim. Refuses a
       * booking that changed there since staff saw it, and one whose Entry pack
       * entry needs staff's answer. Returns whether Dotypos cancelled it before
       * the booked day ended, and staff's answer when it decided that.
       */
      const checkDotyposCancellation = Effect.fnUntraced(function* (
        input: ReservationCancellationInput,
        current: WorkspaceReservation,
        details: WorkspaceReservationDetails
      ) {
        const booking =
          details.providerStatus === "CANCELLED"
            ? yield* dotypos
                .getReservationWithoutCustomer(details.dotyposReservationId)
                .pipe(
                  Effect.map(({ status, versionDate }) => ({
                    status,
                    updatedAt: versionDate ?? null,
                  })),
                  Effect.mapError((cause) =>
                    cancellationFailed(
                      "details_unavailable",
                      "The current reservation details could not be loaded.",
                      cause
                    )
                  )
                )
            : {
                status: details.providerStatus,
                updatedAt: details.providerUpdatedAt ?? null,
              };
        const cancelled = booking.status === "CANCELLED";
        const seen = input.dotyposCancellation;
        const seenAt =
          cancelled || current.dotyposCancellationSeenAt
            ? yield* reservations.recordDotyposCancellation({
                id: current.id,
                cancelled,
                seenAt: Temporal.Now.instant(),
              })
            : null;
        const changed =
          booking.status !== details.providerStatus ||
          booking.updatedAt !== (details.providerUpdatedAt ?? null) ||
          (seen && (!cancelled || seen.bookingUpdatedAt !== booking.updatedAt));
        if (changed) {
          return yield* new ReservationCancellationError({
            code: "not_cancellable",
            reason: "changed",
            message:
              "The booking changed in Dotypos since you opened it. Refresh and review it again.",
          });
        }
        if (!cancelled || !seenAt) return { inTime: false, answer: null };
        const bookedDay = getWorkspaceDate(details.reservedFrom);
        const asks =
          !input.isEntrySettledByPassChange &&
          (yield* asksCancelledInTime(db, {
            bookedDay,
            reservation: current,
            seenAt,
          }));
        if (!asks) {
          return { inTime: isByEndOfDay(seenAt, bookedDay), answer: null };
        }
        if (seen?.cancelledInTime === undefined) {
          return yield* new ReservationCancellationError({
            code: "not_cancellable",
            reason: "cancelled_in_dotypos",
            message:
              "Dotypos already cancelled this booking, and Workspace first saw that after the booked day. The operator must say whether it was cancelled before the day ended, which decides if its Entry pack entry goes back. Answer on the reservation page, or with `dhw reservations cancel <reservation-id> --cancelled-in-time yes|no` (update dhw if it doesn't know the option). An assistant asks the operator, then calls admin_cancel_reservation with dotyposCancellation: bookingUpdatedAt from the reservation and the operator's answer as cancelledInTime.",
          });
        }
        return { inTime: seen.cancelledInTime, answer: seen.cancelledInTime };
      });

      /**
       * Refuses a booking that isn't what staff confirmed any more, and answers
       * the version they did confirm; null for a caller that confirmed none.
       * Runs in the claim's transaction, after the claim settled the booking's
       * late payments, so the money it reads is what the completion marks as
       * owed.
       */
      const checkConfirmedFacts = Effect.fnUntraced(
        function* (
          confirmedFactsVersion: string | undefined,
          details: WorkspaceReservationDetails,
          payment: Parameters<typeof requireConfirmedFacts>[2]["payment"]
        ) {
          if (!confirmedFactsVersion) return null;
          const { db: claimDb } = yield* WorkspaceTransaction;
          const { booking } = yield* requireConfirmedFacts(claimDb, dotypos, {
            confirmedFactsVersion,
            dotyposReservationId: details.dotyposReservationId,
            payment,
          });
          // `details` said whether Dotypos still has to cancel it.
          if (booking.status !== details.providerStatus) {
            return yield* confirmationStale();
          }
          return { versionDate: booking.versionDate ?? null };
        },
        Effect.mapError((cause) => {
          if (cause._tag === "ConfirmedFactsChanged")
            return confirmationStale();
          if (
            cause._tag === "ReservationCancellationError" ||
            isDatabaseQueryError(cause)
          ) {
            return cause;
          }
          return cancellationFailed(
            "details_unavailable",
            "The current reservation details could not be loaded.",
            cause
          );
        })
      );

      /**
       * Reads what the cancellation will do to the reservation's invoice. An
       * unreadable invoice stops it; consequences the operator did not see
       * refuse it. Runs in the claim's transaction, after the claim.
       */
      const checkInvoiceConsequences = Effect.fnUntraced(function* (
        input: ReservationCancellationInput
      ) {
        const plan = yield* invoiceCancellation
          .planForReservation(input.reservationId)
          .pipe(
            Effect.mapError((cause) =>
              cause.code === "document_unavailable"
                ? cancellationFailed(
                    "invoice_unavailable",
                    "The reservation's invoice could not be read, so it cannot be cancelled with the reservation.",
                    cause
                  )
                : cancellationFailed(
                    "reservation_unavailable",
                    "The reservation's invoice could not be loaded.",
                    cause
                  )
            )
          );
        const confirmed = input.confirmedConsequences;
        if (
          plan &&
          confirmed &&
          (!confirmed.invoice ||
            (plan.customerNotice === "owed" && !confirmed.customerNotice))
        ) {
          return yield* new ReservationCancellationError({
            code: "not_cancellable",
            reason: "confirmation_stale",
            message:
              "The reservation's invoice changed since the cancellation was confirmed. Refresh and review the consequences again.",
          });
        }
        if (
          plan &&
          input.invoiceEventDate !== undefined &&
          input.invoiceEventDate < plan.invoice.issuedOn
        ) {
          return yield* new ReservationCancellationError({
            code: "not_cancellable",
            reason: "confirmation_stale",
            message:
              "The reservation's invoice changed since the cancellation was confirmed. Refresh and review the consequences again.",
          });
        }
      });

      /**
       * What a staff cancellation adds to the shared one: the check of a
       * cancellation made in Dotypos before the claim, the operator's audit
       * entries, and the invoice cancelled with the reservation. An invoice
       * issued before the claim is seen by the check, and one issued after it
       * is refused, so the check reads the one the completion cancels.
       */
      const beginStaffCancellation = Effect.fnUntraced(function* (
        input: ReservationCancellationInput,
        {
          details,
          reservation,
        }: {
          readonly details: WorkspaceReservationDetails;
          readonly reservation: WorkspaceReservation;
        }
      ) {
        const { id } = reservation;
        const cancelledInDotypos = yield* checkDotyposCancellation(
          input,
          reservation,
          details
        ).pipe(
          Effect.mapError((cause) =>
            isDatabaseQueryError(cause)
              ? cancellationFailed(
                  "reservation_unavailable",
                  "The booking's cancellation in Dotypos could not be recorded.",
                  cause
                )
              : cause
          )
        );
        const audit = yield* startReservationAudit(input.actor);
        const bookedDay = getWorkspaceDate(details.reservedFrom);
        return {
          claimed: ({ forcedPendingPayment, reservation: claimed }) =>
            recordOperatorCancellationClaim({
              audit,
              claimed,
              forcedPendingPayment,
            }).pipe(
              Effect.andThen(() => checkInvoiceConsequences(input)),
              Effect.andThen(() =>
                checkConfirmedFacts(input.confirmedFactsVersion, details, {
                  bookedDay,
                  dotyposCancellation: {
                    asks: cancelledInDotypos.answer !== null,
                    inTime: cancelledInDotypos.inTime,
                  },
                  reservation: claimed,
                })
              )
            ),
          completed: Effect.fnUntraced(function* ({ cancelledAt }) {
            const returnedEntry = yield* recordOperatorCancellation({
              audit,
              id,
              cancelledAt,
              bookedDay,
              cancelledInDotyposInTime: cancelledInDotypos.inTime,
              cancelledInTimeAnswer: cancelledInDotypos.answer,
            });
            const invoiceRecording =
              yield* invoiceCancellation.recordForReservation({
                reservationId: id,
                actor: input.actor,
                ...(input.invoiceEventDate !== undefined && {
                  eventDate: input.invoiceEventDate,
                }),
              });
            return { returnedEntry, invoiceRecording };
          }),
          failed: (step) =>
            recordOperatorCancellationFailure({ audit, id, step }),
        } satisfies ReservationCancellationSteps<{
          readonly returnedEntry: ReturnedPackEntry | null;
          readonly invoiceRecording: ReservationInvoiceRecording | null;
        }>;
      });

      const deliverInvoiceNotices = (
        recording: ReservationInvoiceRecording | null
      ) =>
        recording
          ? invoiceCancellation.deliverNotices(recording).pipe(
              Effect.map(
                ({ notices }): ReservationInvoiceCancellation => ({
                  outcome: recording.changed
                    ? "cancelled"
                    : "already_cancelled",
                  invoiceId: recording.record.invoiceId,
                  invoiceNumber: recording.invoiceNumber,
                  correctiveDocumentNumber:
                    recording.record.correctiveDocumentNumber,
                  notices,
                })
              )
            )
          : Effect.succeed(null);

      /**
       * Records that the customer was told about the cancellation, so a
       * restore can tell them in turn. The email went out either way, so a
       * failed record only logs.
       */
      const recordCancellationEmail = (input: {
        readonly id: WorkspaceReservationId;
        readonly cancelledAt: Temporal.Instant;
      }) =>
        reservations
          .recordCancellationEmailSent({
            ...input,
            sentAt: Temporal.Now.instant(),
          })
          .pipe(
            Effect.flatMap((recorded) =>
              recorded
                ? Effect.void
                : Effect.logWarning(
                    "The cancellation email was sent after the reservation changed, so it was not recorded."
                  )
            ),
            Effect.catch((cause) =>
              Effect.logWarning(
                "The sent cancellation email could not be recorded.",
                cause
              )
            )
          );

      /** The restored reservation's latest invoice when it is the replacement of `cancelled`. */
      const findReplacement = (
        reservationId: WorkspaceReservationId,
        cancelled: InvoiceId
      ) =>
        readReservationInvoiceStanding(db, reservationId).pipe(
          Effect.map((latest) =>
            latest && latest.state === "live" && latest.id !== cancelled
              ? latest
              : null
          ),
          Effect.orElseSucceed(() => null)
        );

      /**
       * After a failed replacement, the retry its origin has: the
       * paid-fulfillment queue, whose run for a fulfilled order issues and
       * sends its invoice alone, retries a `payment` one (`retrying`). A
       * `post_order` one isn't queued (`failed`): the customer's post-order
       * page offers the invoice again, and a rerun of the restore issues it.
       */
      const settleFailedReplacement = Effect.fnUntraced(function* (input: {
        readonly reservationId: WorkspaceReservationId;
        readonly cancelled: InvoiceId;
        readonly origin: "payment" | "post_order";
        readonly cause: unknown;
      }) {
        yield* Effect.logError(
          "The restored reservation's replacement invoice failed after the restore committed.",
          { origin: input.origin, cause: input.cause }
        );
        const queued =
          input.origin === "payment" &&
          (yield* paidFulfillment
            .enqueue({
              orderId: input.reservationId,
              replacesInvoiceId: input.cancelled,
            })
            .pipe(
              Effect.as(true),
              Effect.catch((cause) =>
                Effect.logFatal(
                  "The restored reservation's replacement invoice could not be queued for retry.",
                  cause
                ).pipe(Effect.as(false))
              )
            ));
        const replacement = yield* findReplacement(
          input.reservationId,
          input.cancelled
        );
        return {
          outcome: queued ? "retrying" : "failed",
          invoiceId: replacement?.id ?? null,
          invoiceNumber: replacement?.invoiceNumber ?? null,
        } satisfies ReservationRestorationInvoice;
      });

      const notIssued: ReservationRestorationInvoice = {
        outcome: "not_issued",
        invoiceId: null,
        invoiceNumber: null,
      };

      /**
       * Issues the invoice a finished booking asked for at payment and never
       * got, because paid fulfillment issues none for a cancelled booking.
       * Without a requested invoice, or once one exists, it issues nothing. A
       * failure keeps the restore, and a rerun of the restore issues it.
       */
      const issueWithheldInvoice = Effect.fnUntraced(
        function* (reservationId: WorkspaceReservationId) {
          const reservation = yield* reservations.findById(reservationId);
          if (!reservation || !isFulfilledReservation(reservation)) return null;
          yield* reservationInvoices.issueAfterFulfillment({ reservationId });
          const issued = yield* readReservationInvoiceStanding(
            db,
            reservationId
          );
          return issued
            ? ({
                outcome: "issued",
                invoiceId: issued.id,
                invoiceNumber: issued.invoiceNumber,
              } satisfies ReservationRestorationInvoice)
            : null;
        },
        (effect, reservationId) =>
          effect.pipe(
            Effect.catch((cause) =>
              Effect.logFatal(
                "The restored reservation's invoice could not be issued; a rerun of the restore issues it.",
                cause
              ).pipe(
                Effect.andThen(
                  readReservationInvoiceStanding(db, reservationId).pipe(
                    Effect.orElseSucceed(() => null)
                  )
                ),
                Effect.map(
                  (issued): ReservationRestorationInvoice => ({
                    outcome: "failed",
                    invoiceId: issued?.id ?? null,
                    invoiceNumber: issued?.invoiceNumber ?? null,
                  })
                )
              )
            )
          )
      );

      /**
       * Issues the replacement of the invoice cancelled with the reservation,
       * once the restore committed, through the issuance the cancelled one
       * came from: a credit note is never undone, so the restored reservation
       * gets a new invoice. A failure keeps the restore. A rerun of the
       * restore issues a replacement still owed. Like the restore email and
       * the cancellation notices, it absorbs typed failures only.
       */
      const issueReplacementInvoice = Effect.fnUntraced(function* (
        reservationId: WorkspaceReservationId
      ) {
        const standing = yield* readReservationInvoiceStanding(
          db,
          reservationId
        ).pipe(
          Effect.catch((cause) =>
            Effect.logFatal(
              "The restored reservation's invoice could not be read, so no replacement was issued; a rerun of the restore issues it.",
              cause
            ).pipe(Effect.as("unread" as const))
          )
        );
        if (standing === "unread") return null;
        if (!standing) return yield* issueWithheldInvoice(reservationId);
        if (!isInvoiceReplacedOnRestoration(standing)) return null;
        const plan = yield* reservationInvoices
          .planRestoredInvoice({ reservationId })
          .pipe(Effect.result);
        if (Result.isFailure(plan)) {
          yield* Effect.logFatal(
            "The restored reservation's replacement invoice could not be planned; a rerun of the restore issues it.",
            plan.failure
          );
          return {
            outcome: "failed",
            invoiceId: null,
            invoiceNumber: null,
          } satisfies ReservationRestorationInvoice;
        }
        if (plan.success.kind === "not_owed") return null;
        if (plan.success.kind === "unreadable") return notIssued;
        const reissue = plan.success;
        return yield* reservationInvoices.issueRestoredInvoice(reissue).pipe(
          Effect.map(
            (issued): ReservationRestorationInvoice =>
              issued === null
                ? notIssued
                : {
                    // A post-order replacement whose email failed waits for
                    // the customer's resend, as after creating one.
                    outcome: issued.delivered ? "issued" : "failed",
                    invoiceId: issued.invoiceId,
                    invoiceNumber: issued.invoiceNumber,
                  }
          ),
          Effect.catch((cause) =>
            settleFailedReplacement({
              reservationId,
              cancelled: reissue.cancelled.id,
              origin: reissue.origin,
              cause,
            })
          )
        );
      });

      return {
        readAudit: (input) => transaction(readReservationAudit(input)),
        cancel: Effect.fn("ReservationAdministrationService.cancel")(
          function* (input) {
            const cancellation = yield* cancellations
              .cancelWith(
                {
                  reservationId: input.reservationId,
                  cause: "operator",
                  force: input.force,
                },
                (booking) => beginStaffCancellation(input, booking)
              )
              .pipe(
                Effect.mapError(
                  ({ cause, code, message, reason }) =>
                    new ReservationAdministrationError({
                      code,
                      reason,
                      message,
                      ...(cause !== undefined && { cause }),
                    })
                )
              );
            if (cancellation.outcome === "already_cancelled") {
              yield* reportVerdict("unchanged");
              return {
                outcome: "already_cancelled",
                email: "not_requested",
                invoice: null,
              };
            }
            const {
              cancelledAt,
              recorded: { invoiceRecording, returnedEntry },
              reservation: details,
            } = cancellation;
            const refund = input.sendCancellationEmail
              ? yield* readCancellationRefundOutcome(db, input.reservationId)
              : undefined;
            const email = yield* sendLoadedCancellationEmail({
              send: input.sendCancellationEmail,
              cancelledAt,
              details,
              emails,
              returnedEntry,
              ...(refund && { refund }),
            });
            if (email === "sent") {
              yield* recordCancellationEmail({
                id: input.reservationId,
                cancelledAt,
              });
            }
            const invoice = yield* deliverInvoiceNotices(invoiceRecording);
            yield* reportVerdict("changed");
            return { outcome: "cancelled", email, invoice };
          }
        ),
        restore: Effect.fn("ReservationAdministrationService.restore")(
          function* (input) {
            const { result, verdict } = yield* restoration.restore(input);
            const invoice = yield* issueReplacementInvoice(input.reservationId);
            yield* reportVerdict(
              restoreVerdict(verdict, restoredInvoiceVerdict(invoice))
            );
            return { ...result, invoice };
          }
        ),
      } satisfies IReservationAdministrationService;
    })
  ).pipe(
    // It has one implementation: tests substitute what it cancels through.
    Layer.provide(ReservationCancellation.Default)
  );

  /**
   * The service as an administration API serves it. An administration API
   * builds its services once per process, so each cancellation and restore
   * builds its own seating-map release decision and the reservation details
   * read over it, which would otherwise reach every later request. `shared`
   * holds no request state: it builds once with the returned Layer, and
   * every operation takes that instance.
   */
  static perOperationOver = <E, R>(
    shared: Layer.Layer<
      | AccountingDocumentSnapshots
      | DotyposService
      | InvoiceCancellationService
      | PaidFulfillmentQueueService
      | PaymentRefundService
      | ReservationInvoiceService
      | ReservationAccessService
      | WorkspaceDatabase
      | WorkspaceDatabaseAdvisoryLock
      | WorkspaceFeatureFlagService
      | WorkspaceReservationEmailService
      | WorkspaceReservationRepository
      | WorkspaceTableAssignmentService,
      E,
      R
    >
  ) =>
    servicePerOperation(
      this,
      (run) => ({
        cancel: (input) => run((instance) => instance.cancel(input)),
        restore: (input) => run((instance) => instance.restore(input)),
        readAudit: (input) => run((instance) => instance.readAudit(input)),
      }),
      this.Default.pipe(
        Layer.provide(ReservationRestorationService.Default),
        Layer.provide(WorkspaceReservationService.Default),
        Layer.provide(SeatingMapReleaseGate.Default)
      )
    ).pipe(Layer.provide(shared));

  /**
   * The service over the deployment's integrations, leaving the database, its
   * advisory lock and the queue publisher to the caller.
   */
  static overHost = <E, R>(refunds: Layer.Layer<PaymentRefundService, E, R>) =>
    this.perOperationOver(
      Layer.mergeAll(
        inheritedLayer(WorkspaceDatabase),
        inheritedLayer(WorkspaceDatabaseAdvisoryLock),
        WorkspaceReservationEmailService.Default.pipe(
          Layer.provide(
            Layer.provideMerge(
              ReservationInvitations.LiveOverDatabase,
              Layer.provideMerge(
                Layer.provideMerge(
                  ReportedWorkspaceEmail.LiveOverDatabase,
                  WorkspaceCheckoutNetworkDetailsService.Default
                ),
                CustomerEmailLocaleService.Default
              )
            )
          )
        ),
        WorkspaceReservationRepository.Default,
        WorkspaceDotyposLayer,
        WorkspaceFeatureFlagService.Default,
        InvoiceCancellationService.LiveOverDatabase,
        PaidFulfillmentQueuePublication.Default,
        ReservationInvoiceService.LiveOverDatabase,
        refunds,
        AccountingDocumentSnapshots.Default.pipe(
          Layer.provide(AccountingSnapshotKeyService.Default)
        ),
        ReservationAccessService.LiveOverDatabase,
        WorkspaceTableAssignmentService.WithoutPassDayMoves.pipe(
          Layer.provide(WorkspaceReservationRepository.Default),
          Layer.provide(WorkspaceDotyposLayer)
        )
      )
    );

  static LiveOverHost = this.overHost(PaymentRefundService.LiveOverDatabase);

  /**
   * The service over the deployment's database and lock, leaving the queue
   * publisher to the caller: each deployment publishes its own way.
   */
  static Live = this.LiveOverHost.pipe(
    Layer.provide(WorkspaceDatabaseAdvisoryLock.Default),
    Layer.provide(WorkspaceDatabase.Default)
  );
}

type IWorkspaceReservationEmailService =
  WorkspaceReservationEmailService["Service"];

const sendLoadedCancellationEmail = ({
  cancelledAt,
  details,
  emails,
  refund,
  returnedEntry,
  send,
}: {
  readonly cancelledAt: Temporal.Instant;
  readonly details: Parameters<
    IWorkspaceReservationEmailService["sendCancellationEmail"]
  >[0]["reservation"];
  readonly emails: IWorkspaceReservationEmailService;
  readonly refund?: Parameters<
    IWorkspaceReservationEmailService["sendCancellationEmail"]
  >[0]["refund"];
  readonly returnedEntry: ReturnedPackEntry | null;
  readonly send: boolean;
}) =>
  emails
    .sendCancellationEmail({
      reservation: details,
      cancelledAt,
      returnedEntry,
      ...(refund && { refund }),
    })
    .pipe(
      Effect.as("sent" as const),
      Effect.orElseSucceed(() => "failed" as const),
      Effect.when(Effect.succeed(send)),
      Effect.map(Option.getOrElse(() => "not_requested" as const))
    );

const cancellationFailed = (
  reason: ReservationCancellationFailureReason,
  message: string,
  cause: unknown
) =>
  new ReservationCancellationError({
    code: "cancellation_failed",
    reason,
    message,
    cause,
  });
