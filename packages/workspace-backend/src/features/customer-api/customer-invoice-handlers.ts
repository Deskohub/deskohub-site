import { defaultLocale } from "@deskohub/i18n/locale-routing";
import {
  type CustomerInvoice,
  CustomerInvoiceNotFound,
  WorkspaceCustomerApi,
} from "@deskohub/workspace-customer-api";
import { Effect, Layer } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { CustomerAuthentication } from "../account/backend/customer-authentication.service";
import {
  type CustomerInvoiceListing,
  CustomerInvoiceService,
} from "../account/backend/customer-invoice.service";
import type {
  CustomerInvoiceNotFoundError,
  CustomerInvoicesLoadError,
  CustomerInvoicesUnavailableError,
} from "../account/backend/customer-invoice-records";
import { CustomerAccountLayers } from "./customer-account-layers";
import { answerCustomerApiFailure } from "./customer-api-failure";
import {
  answerFileDownload,
  type CustomerFileDownload,
} from "./customer-file-download";

/**
 * The invoices group's handlers, over the account's `CustomerInvoiceService`
 * as the account page uses it, read under the request's own account
 * standing. The service authorizes every call and reads only the account's
 * own customer's invoices; an invoice it can't find, someone else's
 * included, is not found. A refused account answers as the account
 * endpoints do.
 */
export const CustomerInvoicesApiHandlers = HttpApiBuilder.group(
  WorkspaceCustomerApi,
  "invoices",
  Effect.fn(function* (handlers) {
    const { services } = yield* CustomerAccountLayers;
    // The authentication the session middleware read the request through.
    const authentication = Layer.succeed(
      CustomerAuthentication,
      yield* CustomerAuthentication
    );
    const invoices = services.invoices.pipe(
      Layer.provide(services.currentAccount),
      Layer.provide(authentication)
    );

    return handlers
      .handle("listInvoices", ({ query: { locale = defaultLocale } }) =>
        Effect.flatMap(CustomerInvoiceService, (service) =>
          service.list({ locale })
        ).pipe(
          Effect.provide(invoices),
          Effect.catchTag("CustomerInvoicesUnavailableError", ({ account }) =>
            Effect.fail(account)
          ),
          answerCustomerApiFailure("customerApi.listInvoices"),
          Effect.map((summaries) => ({
            invoices: summaries.map(answerInvoice),
          }))
        )
      )
      .handle("getInvoicePdf", ({ params: { invoiceId } }) =>
        Effect.flatMap(CustomerInvoiceService, (service) =>
          service.pdf(invoiceId)
        ).pipe(
          Effect.provide(invoices),
          answerInvoiceFile("customerApi.getInvoicePdf")
        )
      )
      .handle("getCorrectiveDocumentPdf", ({ params: { invoiceId } }) =>
        Effect.flatMap(CustomerInvoiceService, (service) =>
          service.correctiveDocumentPdf(invoiceId)
        ).pipe(
          Effect.provide(invoices),
          answerInvoiceFile("customerApi.getCorrectiveDocumentPdf")
        )
      )
      .handle(
        "getPartialCreditPdf",
        ({ params: { invoiceId, creditNoteId } }) =>
          Effect.flatMap(CustomerInvoiceService, (service) =>
            service.partialCreditDocumentPdf(invoiceId, creditNoteId)
          ).pipe(
            Effect.provide(invoices),
            answerInvoiceFile("customerApi.getPartialCreditPdf")
          )
      );
  })
);

/**
 * One of the account's invoice PDFs as a download: an invoice the service
 * can't find is not found, and a refused account answers as the account
 * endpoints do.
 */
const answerInvoiceFile =
  (operation: string) =>
  <R>(
    read: Effect.Effect<
      CustomerFileDownload,
      | CustomerInvoiceNotFoundError
      | CustomerInvoicesUnavailableError
      | CustomerInvoicesLoadError,
      R
    >
  ) =>
    read.pipe(
      Effect.catchTags(
        {
          CustomerInvoiceNotFoundError: () =>
            Effect.fail(new CustomerInvoiceNotFound()),
          CustomerInvoicesUnavailableError: ({ account }) =>
            answerCustomerApiFailure(operation)(Effect.fail(account)),
        },
        (failure) => answerCustomerApiFailure(operation)(Effect.fail(failure))
      ),
      Effect.map(answerFileDownload("application/pdf"))
    );

/** An invoice as the contract carries it, without unknown fields. */
const answerInvoice = ({
  id,
  invoiceNumber,
  workspaceReservationId,
  issuedOn,
  total: { amount, currency },
  paymentStatus,
  dueDate,
  cancellation,
  partialCredits,
  creditedTotal,
  remainingTotal,
  reservation,
}: CustomerInvoiceListing): CustomerInvoice => ({
  id,
  invoiceNumber,
  issuedOn,
  total: { amount, currency },
  paymentStatus,
  ...(dueDate !== null && { dueDate }),
  ...(workspaceReservationId && { orderId: workspaceReservationId }),
  ...(cancellation && {
    cancellation: {
      correctiveDocumentNumber: cancellation.correctiveDocumentNumber,
      correctiveDocumentDownloadable: true,
    },
  }),
  ...(partialCredits.length > 0 && {
    partialCredits: partialCredits.map((credit) => ({
      id: credit.id,
      documentNumber: credit.documentNumber,
      issuedOn: credit.issuedOn,
      creditedAmount: {
        amount: credit.creditedAmount.amount,
        currency: credit.creditedAmount.currency,
      },
    })),
    creditedTotal: {
      amount: creditedTotal.amount,
      currency: creditedTotal.currency,
    },
    remainingTotal: {
      amount: remainingTotal.amount,
      currency: remainingTotal.currency,
    },
  }),
  ...(reservation && {
    reservation: {
      productName: reservation.productName,
      ...(reservation.seats !== null && { seats: reservation.seats }),
      startsAt: reservation.startsAt,
      endsAt: reservation.endsAt,
    },
  }),
});
