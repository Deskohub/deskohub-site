import { CurrentAdministrationCaller } from "@deskohub/workspace-admin-api";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { InvoiceAdministrationNotFoundError } from "@deskohub/workspace-domain/features/accounting/admin/invoice-administration-identifier";
import { InvoiceCancellationError } from "@deskohub/workspace-domain/features/accounting/invoice-cancellation";
import { invoiceIssuedPlainDate } from "@deskohub/workspace-domain/features/accounting/partial-refund-credit-note-policy";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import {
  AdminInvoiceArchiveRejected,
  AdminInvoiceCancellationRejected,
  AdminInvoiceCreationInProgress,
  AdminInvoiceCustomerRejected,
  AdminInvoiceEmailAlreadyAccepted,
  AdminInvoiceNotFound,
  AdminInvoicePartialCreditRejected,
  AdminInvoicePaymentRejected,
  AdminInvoiceReservationCancellationRejected,
  AdminInvoicesRpcs,
  AdminInvoicesUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Schema } from "effect";
import { answerUnavailable } from "../../../shared/answer-unavailable";
import { ConfiguredCloudTasksPublisher } from "../../../shared/backend/queue/configured-cloud-tasks-publisher";
import type { QueuePublisher } from "../../../shared/backend/queue/queue-publisher";
import { collectCacheInvalidationQueuingFailures } from "../../../shared/frontend-invalidation-queue";
import { WorkerPaymentProviders } from "../../../workers/payment-provider";
import { RequireAdministratorDefault } from "../../account/auth/rpc-session";
import { currentAdministrationProvenance } from "../../administration/administration-provenance";
import { AdministrationReservationReads } from "../../administration/administration-reservation-reads.service";
import { ReservationAdministrationService } from "../../administration/reservation-administration.service";
import { ReservationAdministrationError } from "../../administration/reservation-administration-error";
import { PaymentRefundService } from "../../checkout/backend/payment/payment-refund.service";
import { PaymentRefundRepository } from "../../checkout/backend/repositories/payment-refund.repository";
import { StandaloneFeatureFlagSourcesLayer } from "../../feature-flags/backend/standalone-feature-flag-sources";
import { InvoiceAdministrationService } from "./invoice-administration.service";
import { InvoiceBreadcrumbService } from "./invoice-breadcrumb.service";
import { InvoicePreviews } from "./invoice-previews.service";

/** The Admin UI reads hidden invoices as not found. */
const adminUiScope = { includeArchived: false } as const;

type InvoiceSources =
  | InvoiceAdministrationService
  | InvoiceBreadcrumbService
  | InvoicePreviews
  | AdministrationReservationReads
  | QueuePublisher;

type WireRefusal =
  | AdminInvoiceArchiveRejected
  | AdminInvoiceCancellationRejected
  | AdminInvoiceCreationInProgress
  | AdminInvoiceCustomerRejected
  | AdminInvoiceEmailAlreadyAccepted
  | AdminInvoiceNotFound
  | AdminInvoicePartialCreditRejected
  | AdminInvoicePaymentRejected
  | AdminInvoiceReservationCancellationRejected;

const isWireRefusal = <E>(error: E): error is Extract<E, WireRefusal> =>
  error instanceof AdminInvoiceArchiveRejected ||
  error instanceof AdminInvoiceCancellationRejected ||
  error instanceof AdminInvoiceCreationInProgress ||
  error instanceof AdminInvoiceCustomerRejected ||
  error instanceof AdminInvoiceEmailAlreadyAccepted ||
  error instanceof AdminInvoiceNotFound ||
  error instanceof AdminInvoicePartialCreditRejected ||
  error instanceof AdminInvoicePaymentRejected ||
  error instanceof AdminInvoiceReservationCancellationRejected;

/**
 * Keeps the refusals a call already worded for the Admin UI; any other
 * failure or defect reads as the invoices being unavailable.
 */
const refusedOrUnavailable = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    answerUnavailable(
      () => new AdminInvoicesUnavailable(),
      (failure) => (isWireRefusal(failure) ? failure : undefined)
    )
  );

const notFound = () => Effect.fail(new AdminInvoiceNotFound());

/**
 * Words a cancellation's refusals inside `answerUnavailable`: they can hide
 * a failed read or write, which it logs.
 */
const cancellationRefusal = <E>(failure: E) => {
  if (failure instanceof InvoiceAdministrationNotFoundError) {
    return new AdminInvoiceNotFound();
  }
  if (failure instanceof InvoiceCancellationError) {
    const { code, message } = failure;
    if (
      code === "not_found" ||
      code === "already_cancelled" ||
      code === "invalid_credit_amount" ||
      code === "event_date_in_future" ||
      code === "event_date_before_invoice" ||
      code === "reservation_confirmation_required" ||
      code === "reservation_cancellation_in_progress" ||
      code === "confirmation_stale" ||
      code === "document_unavailable" ||
      code === "persistence_failed"
    ) {
      return new AdminInvoiceCancellationRejected({ code, message });
    }
    return new AdminInvoiceCancellationRejected({
      code: "persistence_failed",
      message,
    });
  }
  return failure instanceof AdminInvoiceCancellationRejected
    ? failure
    : undefined;
};

const partialCreditRefusal = <E>(failure: E) => {
  if (failure instanceof InvoiceAdministrationNotFoundError) {
    return new AdminInvoiceNotFound();
  }
  if (failure instanceof InvoiceCancellationError) {
    const { code, message } = failure;
    if (
      code === "not_found" ||
      code === "already_cancelled" ||
      code === "invalid_credit_amount" ||
      code === "event_date_in_future" ||
      code === "event_date_before_invoice" ||
      code === "confirmation_stale" ||
      code === "document_unavailable" ||
      code === "persistence_failed"
    ) {
      return new AdminInvoicePartialCreditRejected({ code, message });
    }
    return new AdminInvoicePartialCreditRejected({
      code: "persistence_failed",
      message,
    });
  }
  return failure instanceof AdminInvoicePartialCreditRejected
    ? failure
    : undefined;
};

const isReservationCancellationRefusal = Schema.is(
  Schema.Struct({
    code: AdminInvoiceReservationCancellationRejected.fields.code,
    reason: AdminInvoiceReservationCancellationRejected.fields.reason,
  })
);

/**
 * The reservation the invoice's cancellation also cancels, as its
 * confirmation names it. The plan reads a missing reservation as already
 * cancelled, so a missing one here was removed between the two reads.
 */
const readCancelledReservation = Effect.fn(
  "AdminInvoices.readCancelledReservation"
)(function* (reservationId: string) {
  const reads = yield* AdministrationReservationReads;
  const id = workspaceReservationIdSchema.make(reservationId);
  const detail = yield* reads.loadReservation(id);
  if (!detail) {
    return yield* new AdminInvoiceCancellationRejected({
      code: "not_found",
      message: "The invoice's reservation was not found.",
    });
  }
  const { customer, type, product, date, startsAt, endsAt } =
    detail.reservation;
  return {
    reservationId: id,
    customer,
    type,
    product,
    date,
    startsAt,
    endsAt,
    paymentFacts: detail.paymentFacts,
    factsVersion: detail.factsVersion,
  };
});

/**
 * The invoice administration handlers over whichever sources the caller
 * provides. Each call builds its own sources, so a process without Dotypos,
 * email or payment configuration still starts and answers these calls as
 * unavailable.
 */
export const adminInvoicesRpcHandlersOver = <E, R>(
  invoiceSources: Layer.Layer<InvoiceSources, E, R>
) => {
  // A source that can't be built is a defect, which reads as unavailable.
  const sources = Layer.orDie(invoiceSources);
  /** The invoice service, for a mutation that provides the sources itself. */
  const usingInvoices = <A, E2, R2>(
    use: (
      invoices: InvoiceAdministrationService["Service"]
    ) => Effect.Effect<A, E2, R2>
  ) => Effect.flatMap(InvoiceAdministrationService, use);

  const withInvoices = <A, E2, R2>(
    use: (
      invoices: InvoiceAdministrationService["Service"]
    ) => Effect.Effect<A, E2, R2>
  ) =>
    Effect.flatMap(InvoiceAdministrationService, use).pipe(
      Effect.provide(sources)
    );

  return AdminInvoicesRpcs.toLayer(
    AdminInvoicesRpcs.of({
      "AdminInvoices.listInvoices": (query) =>
        withInvoices((invoices) => invoices.listWithUnreadable(query)).pipe(
          refusedOrUnavailable
        ),
      "AdminInvoices.getInvoice": ({ invoiceId }) =>
        withInvoices((invoices) => invoices.get(invoiceId, adminUiScope)).pipe(
          Effect.catchTag("InvoiceAdministrationNotFoundError", notFound),
          refusedOrUnavailable
        ),
      "AdminInvoices.getInvoiceBreadcrumb": ({ invoiceId }) =>
        Effect.flatMap(InvoiceBreadcrumbService, (breadcrumbs) =>
          breadcrumbs.getInvoiceNumber(invoiceId)
        ).pipe(
          Effect.map((invoiceNumber) => ({ invoiceNumber })),
          Effect.provide(sources),
          refusedOrUnavailable
        ),
      "AdminInvoices.getInvoicePdf": ({ invoiceId }) =>
        withInvoices((invoices) =>
          invoices.getPdf(invoiceId, adminUiScope)
        ).pipe(
          Effect.catchTag("InvoiceAdministrationNotFoundError", notFound),
          refusedOrUnavailable
        ),
      "AdminInvoices.getInvoiceCorrectiveDocumentPdf": ({ invoiceId }) =>
        withInvoices((invoices) =>
          invoices.getCorrectiveDocumentPdf(invoiceId, adminUiScope)
        ).pipe(
          Effect.catchTag("InvoiceAdministrationNotFoundError", notFound),
          refusedOrUnavailable
        ),
      "AdminInvoices.getInvoicePartialCreditPdf": ({
        invoiceId,
        creditNoteId,
      }) =>
        withInvoices((invoices) =>
          invoices.getPartialCreditPdf(invoiceId, creditNoteId, adminUiScope)
        ).pipe(
          Effect.catchTag("InvoiceAdministrationNotFoundError", notFound),
          refusedOrUnavailable
        ),
      "AdminInvoices.creditInvoice": ({ invoiceId, ...input }) =>
        collectCacheInvalidationQueuingFailures(
          Effect.gen(function* () {
            const { actor, source } = yield* currentAdministrationProvenance;
            return yield* usingInvoices((invoices) =>
              invoices.credit({
                ...input,
                invoiceId,
                actor: { source, administrator: actor },
              })
            );
          })
        ).pipe(
          Effect.provide(sources),
          answerUnavailable(
            () => new AdminInvoicesUnavailable(),
            partialCreditRefusal
          )
        ),
      "AdminInvoices.getInvoicePreviewPdf": Effect.fn(
        function* ({ previewId }) {
          const { actor } = yield* CurrentAdministrationCaller;
          const previews = yield* InvoicePreviews;
          const preview = yield* previews.open({
            id: previewId,
            administratorAccountId: customerAccountIdSchema.make(
              actor.accountId
            ),
          });
          return yield* Option.match(preview, {
            onNone: notFound,
            onSome: Effect.succeed,
          });
        },
        Effect.provide(sources),
        refusedOrUnavailable
      ),
      "AdminInvoices.getInvoiceCreationDefaults": () =>
        withInvoices((invoices) => invoices.getCreationDefaults()).pipe(
          refusedOrUnavailable
        ),
      "AdminInvoices.previewInvoice": Effect.fn(
        function* (input) {
          const { actor, source } = yield* currentAdministrationProvenance;
          return yield* withInvoices((invoices) =>
            invoices.preview(input, { source, administrator: actor })
          );
        },
        Effect.catchTags({
          InvoiceAdministrationCustomerError: (error) =>
            Effect.fail(
              new AdminInvoiceCustomerRejected({
                reason: error.reason,
                message: error.message,
              })
            ),
        }),
        refusedOrUnavailable
      ),
      "AdminInvoices.createInvoice": (input) =>
        collectCacheInvalidationQueuingFailures(
          Effect.gen(function* () {
            const { actor, source } = yield* currentAdministrationProvenance;
            return yield* usingInvoices((invoices) =>
              invoices.create(input, { source, administrator: actor })
            );
          })
        ).pipe(
          Effect.provide(sources),
          Effect.catchTags({
            InvoiceAdministrationCustomerError: (error) =>
              Effect.fail(
                new AdminInvoiceCustomerRejected({
                  reason: error.reason,
                  message: error.message,
                })
              ),
            InvoiceAdministrationInProgressError: () =>
              Effect.fail(new AdminInvoiceCreationInProgress()),
          }),
          refusedOrUnavailable
        ),
      "AdminInvoices.searchInvoiceCustomers": ({ query }) =>
        withInvoices((invoices) => invoices.searchCustomers(query)).pipe(
          refusedOrUnavailable
        ),
      "AdminInvoices.resendInvoice": ({ invoiceId }) =>
        collectCacheInvalidationQueuingFailures(
          usingInvoices((invoices) => invoices.retry(invoiceId))
        ).pipe(
          Effect.provide(sources),
          Effect.catchTags({
            InvoiceAdministrationNotFoundError: notFound,
            InvoiceEmailAlreadyAcceptedError: ({ message }) =>
              Effect.fail(new AdminInvoiceEmailAlreadyAccepted({ message })),
          }),
          refusedOrUnavailable
        ),
      "AdminInvoices.previewInvoiceCancellation": Effect.fn(
        function* ({ invoiceId }) {
          const invoices = yield* InvoiceAdministrationService;
          const invoice = yield* invoices.get(invoiceId, adminUiScope);
          const plan = invoice.cancellationPlan;
          if (!plan) return { state: "cancelled" as const };
          const reservation =
            plan.reservation === "cancels_reservation" && invoice.reservationId
              ? yield* readCancelledReservation(invoice.reservationId)
              : null;
          return {
            state: "live" as const,
            invoiceNumber: invoice.invoiceNumber,
            customerNotice: plan.customerNotice,
            reservation,
            passStaysActive: plan.passStaysActive,
            total: invoice.total,
            currency: invoice.currency,
            invoiceIssuedOn: invoiceIssuedPlainDate(
              Temporal.Instant.from(invoice.issuedAt),
              workspaceSiteConstants.location.timeZone
            ),
            ...(plan.creditedAmount !== undefined && {
              creditedAmount: plan.creditedAmount,
            }),
            ...(plan.remainingAmount !== undefined && {
              remainingAmount: plan.remainingAmount,
            }),
            ...(plan.partialCreditAllowed !== undefined && {
              partialCreditAllowed: plan.partialCreditAllowed,
            }),
            ...(plan.suggestedCreditAmount !== undefined && {
              suggestedCreditAmount: plan.suggestedCreditAmount,
            }),
          };
        },
        Effect.provide(sources),
        answerUnavailable(
          () => new AdminInvoicesUnavailable(),
          cancellationRefusal
        )
      ),
      "AdminInvoices.cancelInvoice": ({ invoiceId, ...confirmation }) =>
        collectCacheInvalidationQueuingFailures(
          Effect.gen(function* () {
            const { actor, source } = yield* currentAdministrationProvenance;
            return yield* usingInvoices((invoices) =>
              invoices.cancel({
                ...confirmation,
                invoiceId,
                actor: { source, administrator: actor },
              })
            );
          })
        ).pipe(
          Effect.provide(sources),
          answerUnavailable(
            () => new AdminInvoicesUnavailable(),
            (failure) => {
              if (!(failure instanceof ReservationAdministrationError)) {
                return cancellationRefusal(failure);
              }
              const { code, reason, message } = failure;
              const refusal = { code, reason };
              return isReservationCancellationRefusal(refusal)
                ? new AdminInvoiceReservationCancellationRejected({
                    ...refusal,
                    message,
                  })
                : undefined;
            }
          )
        ),
      "AdminInvoices.archiveInvoice": ({ invoiceId }) =>
        collectCacheInvalidationQueuingFailures(
          Effect.gen(function* () {
            const { actor, source } = yield* currentAdministrationProvenance;
            return yield* usingInvoices((invoices) =>
              invoices.archive({
                invoiceId,
                actor: { source, administrator: actor },
              })
            );
          })
        ).pipe(
          Effect.provide(sources),
          Effect.catchTags({
            InvoiceAdministrationNotFoundError: notFound,
            InvoiceArchiveError: (error) =>
              Effect.fail(
                new AdminInvoiceArchiveRejected({
                  code: error.code,
                  message: error.message,
                })
              ),
          }),
          refusedOrUnavailable
        ),
      "AdminInvoices.markInvoicePaid": ({ invoiceId, paidOn }) =>
        collectCacheInvalidationQueuingFailures(
          Effect.gen(function* () {
            const { actor, source } = yield* currentAdministrationProvenance;
            return yield* usingInvoices((invoices) =>
              invoices.markPaid({
                invoiceId,
                paidOn,
                actor: { source, administrator: actor },
              })
            );
          })
        ).pipe(
          Effect.provide(sources),
          Effect.catchTags({
            InvoiceAdministrationNotFoundError: notFound,
            InvoicePaymentError: (error) =>
              Effect.fail(
                new AdminInvoicePaymentRejected({
                  code: error.code,
                  message: error.message,
                })
              ),
          }),
          refusedOrUnavailable
        ),
    })
  );
};

/**
 * The invoice sources over the backend's own integrations. Each request
 * builds them over the host's database and advisory lock, so they share the
 * host's pool, and over the configured Cloud Tasks queue.
 */
export const HostedInvoiceSources = Layer.mergeAll(
  InvoiceAdministrationService.overHost(
    ReservationAdministrationService.overHost(
      PaymentRefundService.Default.pipe(
        Layer.provide(
          Layer.merge(PaymentRefundRepository.Default, WorkerPaymentProviders)
        )
      )
    )
  ),
  InvoicePreviews.LiveOverDatabase,
  AdministrationReservationReads.StandaloneOverDatabase,
  InvoiceBreadcrumbService.Default
).pipe(
  Layer.provide(StandaloneFeatureFlagSourcesLayer),
  Layer.provideMerge(ConfiguredCloudTasksPublisher)
);

/**
 * The invoice administration handlers over the backend's own integrations,
 * and the administrator gate they run behind.
 */
export const AdminInvoicesRpcHandlers = Layer.mergeAll(
  adminInvoicesRpcHandlersOver(HostedInvoiceSources),
  RequireAdministratorDefault
);
