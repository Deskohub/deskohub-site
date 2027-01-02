import "server-only";

import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import type {
  AdministrationInvoiceCancellationInput,
  AdministrationInvoiceCreateInput,
  AdministrationInvoicePartialCreditInput,
  AdministrationInvoicePaymentInput,
} from "@deskohub/workspace-admin-api";
import { AdministrationCorrectiveDocumentId } from "@deskohub/workspace-admin-api";
import { InvoiceSettlement } from "@deskohub/workspace-backend/features/accounting/invoice-settlement";
import {
  decodeInvoiceAdministrationId,
  InvoiceAdministrationNotFoundError,
} from "@deskohub/workspace-domain/features/accounting/admin/invoice-administration-identifier";
import { invoiceBuyerSchema } from "@deskohub/workspace-domain/features/accounting/billing-identity";
import { InvoiceArchiveError } from "@deskohub/workspace-domain/features/accounting/invoice-archive";
import { InvoiceCancellationError } from "@deskohub/workspace-domain/features/accounting/invoice-cancellation";
import { InvoicePaymentError } from "@deskohub/workspace-domain/features/accounting/invoice-payment";
import {
  invoiceIdSchema,
  invoiceVariableSymbolSchema,
} from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import type { AdminInvoiceDetail } from "@deskohub/workspace-rpc";
import { Data, Effect, Layer, Option, Schema } from "effect";
import { AdministrationService } from "@/features/administration/administration.service";
import { currentAdministrationProvenance } from "@/features/administration/administration-provenance";
import { ReservationAdministrationError } from "@/features/administration/reservation-administration.service";
import { getReservationChangeSubject } from "@/features/administration/reservation-change-subject";
import { updateInvalidatedTags } from "@/shared/backend/cache-invalidation";
import { VercelQueuePublisher } from "@/shared/backend/queue/vercel-queue-publisher";
import { withAdministrationTransport } from "@/shared/rpc/administration-transport.server";
import type { WorkspaceRpcClient } from "@/shared/rpc/workspace-rpc-client.server";
import {
  InvoiceAdministrationCustomerError,
  type InvoiceAdministrationDetail,
  InvoiceAdministrationInProgressError,
  InvoiceAdministrationService,
  InvoiceEmailAlreadyAcceptedError,
} from "./invoice-administration.service";
import {
  readInvoiceCancellationPreview,
  toCancelledReservationLabel,
} from "./invoice-cancellation-preview";
import {
  type InvoiceListQuery,
  isInvoiceListFiltered,
} from "./invoice-list-query";
import { InvoicePreviews } from "./invoice-previews.service";

/** The app's own invoice administration, for the local transport. */
const localInvoiceAdministration = InvoiceAdministrationService.Live.pipe(
  Layer.provide(VercelQueuePublisher)
);

/** The Admin UI reads hidden invoices as not found. */
const adminUiScope = { includeArchived: false } as const;

const localInvoices = <A, E, R>(
  use: (
    invoices: InvoiceAdministrationService["Service"]
  ) => Effect.Effect<A, E, R>
) =>
  Effect.flatMap(InvoiceAdministrationService, use).pipe(
    Effect.provide(localInvoiceAdministration)
  );

const notFound = (invoiceId: string) => () =>
  Effect.fail(new InvoiceAdministrationNotFoundError({ invoiceId }));

const decodeBuyer = Schema.decodeUnknownEffect(invoiceBuyerSchema);

const settlementFromWire = (
  settlement: (typeof AdminInvoiceDetail.Type)["settlement"]
): InvoiceAdministrationDetail["settlement"] => {
  switch (settlement._tag) {
    case "Paid":
      return InvoiceSettlement.Paid({
        paidOn:
          settlement.paidOn === null
            ? null
            : plainDateStringSchema.make(settlement.paidOn),
        variableSymbol:
          settlement.variableSymbol === null
            ? null
            : invoiceVariableSymbolSchema.make(settlement.variableSymbol),
      });
    case "PaymentRequested":
      return InvoiceSettlement.PaymentRequested({
        dueDate: plainDateStringSchema.make(settlement.dueDate),
        variableSymbol: invoiceVariableSymbolSchema.make(
          settlement.variableSymbol
        ),
      });
    case "NothingDue":
      return InvoiceSettlement.NothingDue({
        statedDueDate:
          settlement.statedDueDate === null
            ? null
            : plainDateStringSchema.make(settlement.statedDueDate),
      });
  }
};

/** The invoice as the detail page reads it, its buyer branded again. */
const detailFromWire = (detail: typeof AdminInvoiceDetail.Type) =>
  decodeBuyer(detail.buyer).pipe(
    Effect.map(
      (buyer): InvoiceAdministrationDetail => ({
        ...detail,
        passProduct: detail.passProduct ?? null,
        cancellationPlan: detail.cancellationPlan && {
          ...detail.cancellationPlan,
          passStaysActive: detail.cancellationPlan.passStaysActive ?? null,
          partialCreditAllowed:
            detail.cancellationPlan.partialCreditAllowed ?? false,
          suggestedCreditAmount:
            detail.cancellationPlan.suggestedCreditAmount ?? null,
        },
        buyer,
        settlement: settlementFromWire(detail.settlement),
      })
    )
  );

/** The backend predates invoice filters, so it answered with every invoice. */
class InvoiceFiltersUnsupported extends Data.TaggedError(
  "InvoiceFiltersUnsupported"
)<{ readonly message: string }> {}

type InvoicePageRequest = InvoiceListQuery & { readonly newest?: number };

/** One page of the Admin UI's invoice list read from a connected backend client. */
export const listAdministrationInvoicesFromBackend = (
  client: Pick<WorkspaceRpcClient, "listAdministrationInvoices">,
  query: InvoicePageRequest
) =>
  client.listAdministrationInvoices(query).pipe(
    Effect.filterOrFail(
      ({ filtersApplied }) =>
        filtersApplied === true || !isInvoiceListFiltered(query),
      () =>
        new InvoiceFiltersUnsupported({
          message: "The workspace backend can't filter invoices yet.",
        })
    ),
    Effect.map((page) => ({
      ...page,
      items: page.items.map((item) =>
        "documentUnavailable" in item
          ? item
          : { ...item, passProduct: item.passProduct ?? null }
      ),
    }))
  );

/** One page of the Admin UI's invoice list, hidden invoices left out. */
export const listAdministrationInvoices = (
  locale: SupportedLocale,
  query: InvoicePageRequest
) =>
  withAdministrationTransport(
    locale,
    localInvoices((invoices) => invoices.listWithUnreadable(query)),
    (client) => listAdministrationInvoicesFromBackend(client, query)
  );

/** An invoice the Admin UI may read, fetched from a connected backend client. */
export const getAdministrationInvoiceFromBackend = (
  client: Pick<WorkspaceRpcClient, "getAdministrationInvoice">,
  invoiceId: string
) =>
  Effect.flatMap(decodeInvoiceAdministrationId(invoiceId), (id) =>
    client.getAdministrationInvoice({ invoiceId: id })
  ).pipe(
    Effect.catchTag("AdminInvoiceNotFound", notFound(invoiceId)),
    Effect.flatMap(detailFromWire)
  );

/** An invoice the Admin UI may read. */
export const getAdministrationInvoice = (
  locale: SupportedLocale,
  invoiceId: string
) =>
  withAdministrationTransport(
    locale,
    localInvoices((invoices) => invoices.get(invoiceId, adminUiScope)),
    (client) => getAdministrationInvoiceFromBackend(client, invoiceId)
  );

/** New-invoice defaults read from a connected backend client. */
export const getAdministrationInvoiceCreationDefaultsFromBackend = (
  client: Pick<WorkspaceRpcClient, "getAdministrationInvoiceCreationDefaults">
) => client.getAdministrationInvoiceCreationDefaults();

/** What a new invoice starts from. */
export const getAdministrationInvoiceCreationDefaults = (
  locale: SupportedLocale
) =>
  withAdministrationTransport(
    locale,
    localInvoices((invoices) => invoices.getCreationDefaults()),
    getAdministrationInvoiceCreationDefaultsFromBackend
  );

/** An invoice's PDF read from a connected backend client. */
export const getAdministrationInvoicePdfFromBackend = (
  client: Pick<WorkspaceRpcClient, "getAdministrationInvoicePdf">,
  invoiceId: string
) =>
  Effect.flatMap(decodeInvoiceAdministrationId(invoiceId), (id) =>
    client.getAdministrationInvoicePdf({ invoiceId: id })
  ).pipe(Effect.catchTag("AdminInvoiceNotFound", notFound(invoiceId)));

/** An invoice's PDF. */
export const getAdministrationInvoicePdf = (
  locale: SupportedLocale,
  invoiceId: string
) =>
  withAdministrationTransport(
    locale,
    localInvoices((invoices) => invoices.getPdf(invoiceId, adminUiScope)),
    (client) => getAdministrationInvoicePdfFromBackend(client, invoiceId)
  );

/** A cancelled invoice's corrective document PDF read from a connected backend client. */
export const getAdministrationInvoiceCorrectiveDocumentPdfFromBackend = (
  client: Pick<
    WorkspaceRpcClient,
    "getAdministrationInvoiceCorrectiveDocumentPdf"
  >,
  invoiceId: string
) =>
  Effect.flatMap(decodeInvoiceAdministrationId(invoiceId), (id) =>
    client.getAdministrationInvoiceCorrectiveDocumentPdf({ invoiceId: id })
  ).pipe(Effect.catchTag("AdminInvoiceNotFound", notFound(invoiceId)));

/** A cancelled invoice's corrective document PDF. */
export const getAdministrationInvoiceCorrectiveDocumentPdf = (
  locale: SupportedLocale,
  invoiceId: string
) =>
  withAdministrationTransport(
    locale,
    localInvoices((invoices) =>
      invoices.getCorrectiveDocumentPdf(invoiceId, adminUiScope)
    ),
    (client) =>
      getAdministrationInvoiceCorrectiveDocumentPdfFromBackend(
        client,
        invoiceId
      )
  );

/** A partial credit note's PDF read from a connected backend client. */
export const getAdministrationInvoicePartialCreditPdfFromBackend =
  Effect.fnUntraced(function* (
    client: Pick<
      WorkspaceRpcClient,
      "getAdministrationInvoicePartialCreditPdf"
    >,
    invoiceId: string,
    creditNoteId: string
  ) {
    const id = yield* decodeInvoiceAdministrationId(invoiceId);
    const partialCreditId = yield* Schema.decodeEffect(
      AdministrationCorrectiveDocumentId
    )(creditNoteId).pipe(
      Effect.mapError(
        () => new InvoiceAdministrationNotFoundError({ invoiceId })
      )
    );
    return yield* client
      .getAdministrationInvoicePartialCreditPdf({
        invoiceId: id,
        creditNoteId: partialCreditId,
      })
      .pipe(Effect.catchTag("AdminInvoiceNotFound", notFound(invoiceId)));
  });

/** A partial credit note's PDF. */
export const getAdministrationInvoicePartialCreditPdf = (
  locale: SupportedLocale,
  invoiceId: string,
  creditNoteId: string
) =>
  withAdministrationTransport(
    locale,
    localInvoices((invoices) =>
      invoices.getPartialCreditPdf(invoiceId, creditNoteId, adminUiScope)
    ),
    (client) =>
      getAdministrationInvoicePartialCreditPdfFromBackend(
        client,
        invoiceId,
        creditNoteId
      )
  );

/**
 * A kept preview opened through a connected backend client. Ownership is
 * resolved solely by the backend's authenticated caller.
 */
export const openAdministrationInvoicePreviewFromBackend = (
  client: Pick<WorkspaceRpcClient, "getAdministrationInvoicePreviewPdf">,
  previewId: Parameters<InvoicePreviews["Service"]["open"]>[0]["id"]
) =>
  client.getAdministrationInvoicePreviewPdf({ previewId }).pipe(
    Effect.map((pdf) => Option.some(pdf)),
    Effect.catchTag("AdminInvoiceNotFound", () => Effect.succeed(Option.none()))
  );

/**
 * A preview the acting administrator kept and that hasn't expired; none
 * otherwise.
 */
export const openAdministrationInvoicePreview = (
  locale: SupportedLocale,
  input: {
    readonly previewId: Parameters<InvoicePreviews["Service"]["open"]>[0]["id"];
    readonly administratorAccountId: Parameters<
      InvoicePreviews["Service"]["open"]
    >[0]["administratorAccountId"];
  }
) =>
  withAdministrationTransport(
    locale,
    Effect.flatMap(InvoicePreviews, (previews) =>
      previews.open({
        id: input.previewId,
        administratorAccountId: input.administratorAccountId,
      })
    ).pipe(Effect.provide(InvoicePreviews.Live)),
    (client) =>
      openAdministrationInvoicePreviewFromBackend(client, input.previewId)
  );

/** A manual invoice's PDF rendered by a connected backend client without issuing it. */
export const previewAdministrationInvoiceFromBackend = (
  client: Pick<WorkspaceRpcClient, "previewAdministrationInvoice">,
  input: AdministrationInvoiceCreateInput
) =>
  client.previewAdministrationInvoice(input).pipe(
    Effect.catchTags({
      AdminInvoiceCustomerRejected: ({ reason, message }) =>
        Effect.fail(
          new InvoiceAdministrationCustomerError({ reason, message })
        ),
    })
  );

/** A manual invoice's PDF, rendered without issuing it. */
export const previewAdministrationInvoice = (
  locale: SupportedLocale,
  input: AdministrationInvoiceCreateInput
) =>
  withAdministrationTransport(
    locale,
    Effect.gen(function* () {
      const { actor, source } = yield* currentAdministrationProvenance;
      const invoices = yield* InvoiceAdministrationService;
      return yield* invoices.preview(input, { source, administrator: actor });
    }).pipe(Effect.provide(localInvoiceAdministration)),
    (client) => previewAdministrationInvoiceFromBackend(client, input)
  );

/** Issues a manual invoice through a connected backend client. */
export const createAdministrationInvoiceFromBackend = (
  client: Pick<WorkspaceRpcClient, "createAdministrationInvoice">,
  input: AdministrationInvoiceCreateInput
) =>
  client.createAdministrationInvoice(input).pipe(
    Effect.flatMap(updateInvalidatedTags),
    Effect.catchTags({
      AdminInvoiceCustomerRejected: ({ reason, message }) =>
        Effect.fail(
          new InvoiceAdministrationCustomerError({ reason, message })
        ),
      AdminInvoiceCreationInProgress: () =>
        Effect.fail(
          new InvoiceAdministrationInProgressError({
            invoiceId: input.invoiceId,
            message: "The invoice is already being created.",
          })
        ),
    })
  );

/** Issues a manual invoice as the acting administrator. */
export const createAdministrationInvoice = (
  locale: SupportedLocale,
  input: AdministrationInvoiceCreateInput
) =>
  withAdministrationTransport(
    locale,
    Effect.gen(function* () {
      const { actor, source } = yield* currentAdministrationProvenance;
      const invoices = yield* InvoiceAdministrationService;
      return yield* invoices.create(input, { source, administrator: actor });
    }).pipe(Effect.provide(localInvoiceAdministration)),
    (client) => createAdministrationInvoiceFromBackend(client, input)
  );

/** Searches invoiceable customers through a connected backend client. */
export const searchAdministrationInvoiceCustomersFromBackend = (
  client: Pick<WorkspaceRpcClient, "searchAdministrationInvoiceCustomers">,
  query: string
) => client.searchAdministrationInvoiceCustomers({ query });

/** The customers an invoice can be issued to. */
export const searchAdministrationInvoiceCustomers = (
  locale: SupportedLocale,
  query: string
) =>
  withAdministrationTransport(
    locale,
    localInvoices((invoices) => invoices.searchCustomers(query)),
    (client) => searchAdministrationInvoiceCustomersFromBackend(client, query)
  );

/** Retries an invoice's delivery or notices through a connected backend client. */
export const retryAdministrationInvoiceFromBackend = (
  client: Pick<WorkspaceRpcClient, "resendAdministrationInvoice">,
  invoiceId: string
) =>
  Effect.flatMap(decodeInvoiceAdministrationId(invoiceId), (id) =>
    client.resendAdministrationInvoice({ invoiceId: id })
  ).pipe(
    Effect.flatMap(updateInvalidatedTags),
    Effect.catchTags({
      AdminInvoiceNotFound: notFound(invoiceId),
      AdminInvoiceEmailAlreadyAccepted: ({ message }) =>
        Effect.fail(
          new InvoiceEmailAlreadyAcceptedError({ invoiceId, message })
        ),
    })
  );

/** Retries an invoice's delivery, or a cancelled invoice's notices. */
export const retryAdministrationInvoice = (
  locale: SupportedLocale,
  invoiceId: string
) =>
  withAdministrationTransport(
    locale,
    localInvoices((invoices) => invoices.retry(invoiceId)),
    (client) => retryAdministrationInvoiceFromBackend(client, invoiceId)
  );

const cancellationRejection =
  (invoiceId: string) =>
  ({
    code,
    message,
  }: {
    readonly code: InvoiceCancellationError["code"];
    readonly message: string;
  }) =>
    Effect.fail(
      new InvoiceCancellationError({
        code,
        invoiceId: invoiceIdSchema.make(invoiceId),
        message,
      })
    );

/**
 * Reads the cancel confirmation through a connected backend client, naming
 * any reservation it also cancels in the operator's language.
 */
export const previewAdministrationInvoiceCancellationFromBackend = (
  client: Pick<WorkspaceRpcClient, "previewAdministrationInvoiceCancellation">,
  locale: SupportedLocale,
  invoiceId: string
) =>
  Effect.flatMap(decodeInvoiceAdministrationId(invoiceId), (id) =>
    client.previewAdministrationInvoiceCancellation({ invoiceId: id })
  ).pipe(
    Effect.map((preview) =>
      preview.state === "cancelled"
        ? preview
        : {
            ...preview,
            passStaysActive: preview.passStaysActive ?? null,
            reservation:
              preview.reservation === null
                ? null
                : {
                    reservationId: preview.reservation.reservationId,
                    label: toCancelledReservationLabel(
                      preview.reservation,
                      locale
                    ),
                    subject: getReservationChangeSubject(
                      {
                        paymentFacts: preview.reservation.paymentFacts ?? null,
                        reservation: {
                          ...preview.reservation,
                          customer: preview.reservation.customer ?? null,
                        },
                      },
                      locale
                    ),
                  },
          }
    ),
    Effect.catchTags({
      AdminInvoiceNotFound: notFound(invoiceId),
      AdminInvoiceCancellationRejected: cancellationRejection(invoiceId),
    })
  );

/**
 * What the cancel confirmation shows, the reservation it also cancels named
 * in the operator's language.
 */
export const previewAdministrationInvoiceCancellation = (
  locale: SupportedLocale,
  invoiceId: string
) =>
  withAdministrationTransport(
    locale,
    readInvoiceCancellationPreview(invoiceId, locale).pipe(
      Effect.provide(
        Layer.mergeAll(localInvoiceAdministration, AdministrationService.Live)
      )
    ),
    (client) =>
      previewAdministrationInvoiceCancellationFromBackend(
        client,
        locale,
        invoiceId
      )
  );

/** Cancels an invoice (and confirmed reservation) through a connected backend client. */
export const cancelAdministrationInvoiceFromBackend = (
  client: Pick<WorkspaceRpcClient, "cancelAdministrationInvoice">,
  input: AdministrationInvoiceCancellationInput & {
    readonly invoiceId: string;
  }
) =>
  Effect.flatMap(decodeInvoiceAdministrationId(input.invoiceId), (id) =>
    client.cancelAdministrationInvoice({ ...input, invoiceId: id })
  ).pipe(
    Effect.flatMap(updateInvalidatedTags),
    Effect.catchTags({
      AdminInvoiceNotFound: notFound(input.invoiceId),
      AdminInvoiceCancellationRejected: cancellationRejection(input.invoiceId),
      AdminInvoiceReservationCancellationRejected: ({
        code,
        reason,
        message,
      }) =>
        Effect.fail(
          new ReservationAdministrationError({ code, reason, message })
        ),
    })
  );

/** Cancels an invoice, and the reservation it bills when confirmed. */
export const cancelAdministrationInvoice = (
  locale: SupportedLocale,
  input: AdministrationInvoiceCancellationInput & {
    readonly invoiceId: string;
  }
) =>
  withAdministrationTransport(
    locale,
    Effect.gen(function* () {
      const { actor, source } = yield* currentAdministrationProvenance;
      const invoices = yield* InvoiceAdministrationService;
      return yield* invoices.cancel({
        ...input,
        actor: { source, administrator: actor },
      });
    }).pipe(Effect.provide(localInvoiceAdministration)),
    (client) => cancelAdministrationInvoiceFromBackend(client, input)
  );

/** Issues a partial credit note against a live invoice through a connected backend client. */
export const creditAdministrationInvoiceFromBackend = (
  client: Pick<WorkspaceRpcClient, "creditAdministrationInvoice">,
  input: AdministrationInvoicePartialCreditInput & {
    readonly invoiceId: string;
  }
) =>
  Effect.flatMap(decodeInvoiceAdministrationId(input.invoiceId), (id) =>
    client.creditAdministrationInvoice({ ...input, invoiceId: id })
  ).pipe(
    Effect.flatMap(updateInvalidatedTags),
    Effect.catchTags({
      AdminInvoiceNotFound: notFound(input.invoiceId),
      AdminInvoicePartialCreditRejected: cancellationRejection(input.invoiceId),
    })
  );

/** Issues a partial credit note against a live invoice. */
export const creditAdministrationInvoice = (
  locale: SupportedLocale,
  input: AdministrationInvoicePartialCreditInput & {
    readonly invoiceId: string;
  }
) =>
  withAdministrationTransport(
    locale,
    Effect.gen(function* () {
      const { actor, source } = yield* currentAdministrationProvenance;
      const invoices = yield* InvoiceAdministrationService;
      return yield* invoices.credit({
        ...input,
        actor: { source, administrator: actor },
      });
    }).pipe(Effect.provide(localInvoiceAdministration)),
    (client) => creditAdministrationInvoiceFromBackend(client, input)
  );

/** Hides a cancelled invoice from the Admin UI through a connected backend client. */
export const archiveAdministrationInvoiceFromBackend = (
  client: Pick<WorkspaceRpcClient, "archiveAdministrationInvoice">,
  invoiceId: string
) =>
  Effect.flatMap(decodeInvoiceAdministrationId(invoiceId), (id) =>
    client.archiveAdministrationInvoice({ invoiceId: id })
  ).pipe(
    Effect.flatMap(updateInvalidatedTags),
    Effect.catchTags({
      AdminInvoiceNotFound: notFound(invoiceId),
      AdminInvoiceArchiveRejected: ({ code, message }) =>
        Effect.fail(
          new InvoiceArchiveError({
            code,
            invoiceId: invoiceIdSchema.make(invoiceId),
            message,
          })
        ),
    })
  );

/** Hides a cancelled invoice from the Admin UI. */
export const archiveAdministrationInvoice = (
  locale: SupportedLocale,
  invoiceId: string
) =>
  withAdministrationTransport(
    locale,
    Effect.gen(function* () {
      const { actor, source } = yield* currentAdministrationProvenance;
      const invoices = yield* InvoiceAdministrationService;
      return yield* invoices.archive({
        invoiceId,
        actor: { source, administrator: actor },
      });
    }).pipe(Effect.provide(localInvoiceAdministration)),
    (client) => archiveAdministrationInvoiceFromBackend(client, invoiceId)
  );

/** Records payment of an unpaid invoice through a connected backend client. */
export const markAdministrationInvoicePaidFromBackend = (
  client: Pick<WorkspaceRpcClient, "markAdministrationInvoicePaid">,
  input: AdministrationInvoicePaymentInput & { readonly invoiceId: string }
) =>
  Effect.flatMap(decodeInvoiceAdministrationId(input.invoiceId), (id) =>
    client.markAdministrationInvoicePaid({
      invoiceId: id,
      paidOn: input.paidOn,
    })
  ).pipe(
    Effect.flatMap(updateInvalidatedTags),
    Effect.catchTags({
      AdminInvoiceNotFound: notFound(input.invoiceId),
      AdminInvoicePaymentRejected: ({ code, message }) =>
        Effect.fail(
          new InvoicePaymentError({
            code,
            invoiceId: invoiceIdSchema.make(input.invoiceId),
            message,
          })
        ),
    })
  );

/** Records that an invoice issued as unpaid was paid, and when. */
export const markAdministrationInvoicePaid = (
  locale: SupportedLocale,
  input: AdministrationInvoicePaymentInput & { readonly invoiceId: string }
) =>
  withAdministrationTransport(
    locale,
    Effect.gen(function* () {
      const { actor, source } = yield* currentAdministrationProvenance;
      const invoices = yield* InvoiceAdministrationService;
      return yield* invoices.markPaid({
        ...input,
        actor: { source, administrator: actor },
      });
    }).pipe(Effect.provide(localInvoiceAdministration)),
    (client) => markAdministrationInvoicePaidFromBackend(client, input)
  );
