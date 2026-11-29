import {
  authorizeCustomerInvoices,
  CustomerInvoiceNotFoundError,
  CustomerInvoiceRecords,
  type CustomerInvoicesLoadError,
  type CustomerInvoicesUnavailableError,
  failCustomerInvoicesLoad,
} from "@deskohub/workspace-backend/features/account/backend/customer-invoice-records";
import { Context, Effect, Layer } from "effect";
import { AccountingStorage } from "@/features/accounting/backend/accounting-storage";
import {
  type CorrectiveDocumentPdfFile,
  renderCorrectiveDocumentPdfFile,
} from "@/features/accounting/backend/corrective-document-pdf";
import { InvoiceRepository } from "@/features/accounting/backend/invoice.repository";
import { InvoiceCancellationRepository } from "@/features/accounting/backend/invoice-cancellation.repository";
import {
  type InvoicePdfFile,
  renderInvoicePdfFile,
} from "@/features/accounting/backend/invoice-pdf";
import {
  type CustomerInvoiceSummary,
  getCustomerInvoiceCsvColumns,
  getCustomerInvoiceSummary,
  type InvoicedReservation,
} from "@/features/accounting/customer-invoice";
import type { Locale } from "@/features/i18n";
import { workspaceSiteConstants } from "@/shared/utils";
import type { CsvColumn } from "@/shared/utils/csv";
import { currentPlainDate } from "@/shared/utils/temporal";
import { getReservationProductName } from "../reservation-product-name";
import { CurrentCustomerAccount } from "./current-customer-account";
import { CustomerAccountLinkRepository } from "./customer-account-link.repository";

export {
  CustomerInvoiceNotFoundError,
  CustomerInvoicesLoadError,
  CustomerInvoicesUnavailableError,
} from "@deskohub/workspace-backend/features/account/backend/customer-invoice-records";

/**
 * An invoice in the account's list: its summary, with the product an order's
 * invoice booked named from the catalog in the list's locale, as the
 * reservation history names it.
 */
export interface CustomerInvoiceListing
  extends Omit<CustomerInvoiceSummary, "reservation"> {
  readonly reservation:
    | (InvoicedReservation & { readonly productName: string })
    | null;
}

/** The account's invoice export, ready for `createCsvDownloadResponse`. */
interface CustomerInvoiceExport {
  readonly filename: string;
  readonly columns: readonly CsvColumn<CustomerInvoiceSummary>[];
  readonly rows: readonly CustomerInvoiceSummary[];
}

interface ICustomerInvoiceService {
  /**
   * The account's issued invoices, newest issue first, each invoiced
   * product named in `locale`.
   */
  readonly list: (options: {
    readonly locale: Locale;
  }) => Effect.Effect<
    readonly CustomerInvoiceListing[],
    CustomerInvoicesUnavailableError | CustomerInvoicesLoadError
  >;
  /**
   * One of the account's invoices as a PDF file. Another customer's invoice,
   * an unknown id, and text that is no invoice id are all not found.
   */
  readonly pdf: (
    invoiceId: string
  ) => Effect.Effect<
    InvoicePdfFile,
    | CustomerInvoiceNotFoundError
    | CustomerInvoicesUnavailableError
    | CustomerInvoicesLoadError
  >;
  /**
   * The corrective document that cancelled one of the account's invoices, as
   * a PDF file. It answers like `pdf`, and an invoice that isn't cancelled is
   * not found too.
   */
  readonly correctiveDocumentPdf: (
    invoiceId: string
  ) => Effect.Effect<
    CorrectiveDocumentPdfFile,
    | CustomerInvoiceNotFoundError
    | CustomerInvoicesUnavailableError
    | CustomerInvoicesLoadError
  >;
  /** The account's invoices as CSV rows with headers in `locale`. */
  readonly csv: (
    locale: Locale
  ) => Effect.Effect<
    CustomerInvoiceExport,
    CustomerInvoicesUnavailableError | CustomerInvoicesLoadError
  >;
}

const workspaceTimeZone = workspaceSiteConstants.location.timeZone;

/** The service's presentation over the account's authorized records. */
function makeCustomerInvoiceService(
  records: CustomerInvoiceRecords["Service"]
): ICustomerInvoiceService {
  const listWithToday = Effect.Do.pipe(
    Effect.bind("issued", () => records.list),
    Effect.bind("today", () => currentPlainDate(workspaceTimeZone)),
    Effect.map(({ issued, today }) => ({
      today,
      summaries: issued.map((invoice) =>
        getCustomerInvoiceSummary(invoice, today)
      ),
    }))
  );

  const list = ({ locale }: { readonly locale: Locale }) =>
    listWithToday.pipe(
      Effect.map(({ summaries }) =>
        summaries.map(
          ({ reservation, ...summary }): CustomerInvoiceListing => ({
            ...summary,
            reservation: reservation && {
              ...reservation,
              productName: getReservationProductName(
                reservation.product,
                locale
              ),
            },
          })
        )
      ),
      Effect.withSpan("CustomerInvoiceService.list")
    );

  const pdf = Effect.fn("CustomerInvoiceService.pdf")(function* (
    invoiceId: string
  ) {
    const invoice = yield* records.find(invoiceId);
    return yield* renderInvoicePdfFile(invoice.document).pipe(
      Effect.catch(() => failCustomerInvoicesLoad("invoice.pdf"))
    );
  });

  const correctiveDocumentPdf = Effect.fn(
    "CustomerInvoiceService.correctiveDocumentPdf"
  )(function* (invoiceId: string) {
    const document = yield* records.correctiveDocument(invoiceId);
    return yield* renderCorrectiveDocumentPdfFile(document).pipe(
      Effect.catch(() => failCustomerInvoicesLoad("corrective-document.pdf"))
    );
  });

  const csv = Effect.fn("CustomerInvoiceService.csv")(function* (
    locale: Locale
  ) {
    const { today, summaries } = yield* listWithToday;
    return {
      filename: `invoices-${today}.csv`,
      columns: getCustomerInvoiceCsvColumns(locale),
      rows: summaries,
    } satisfies CustomerInvoiceExport;
  });

  return { list, pdf, correctiveDocumentPdf, csv };
}

/**
 * A signed-in customer's own issued invoices. Every operation re-authorizes
 * from the authoritative session: it resolves the account's Dotypos customer
 * and re-reads the account's activity, so a deletion request or a removed
 * login stops it, and reads only that customer's invoices.
 */
export class CustomerInvoiceService extends Context.Service<
  CustomerInvoiceService,
  ICustomerInvoiceService
>()("@deskohub-workspace/account/CustomerInvoiceService") {
  /**
   * Over the account's own invoice records, wherever they are read: the
   * records authorize every call.
   */
  static FromRecords = Layer.effect(
    this,
    Effect.map(CustomerInvoiceRecords, makeCustomerInvoiceService)
  );

  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const currentAccount = yield* CurrentCustomerAccount;
      const links = yield* CustomerAccountLinkRepository;
      const invoices = yield* InvoiceRepository;
      const cancellations = yield* InvoiceCancellationRepository;

      const authorize = authorizeCustomerInvoices(links).pipe(
        Effect.provideService(CurrentCustomerAccount, currentAccount)
      );

      const find = Effect.fnUntraced(function* (invoiceId: string) {
        const account = yield* authorize;
        const invoice = yield* invoices
          .findForCustomer(account.dotyposCustomerId, invoiceId)
          .pipe(Effect.catch(() => failCustomerInvoicesLoad("invoice.read")));
        if (!invoice) return yield* new CustomerInvoiceNotFoundError();
        return invoice;
      });

      return makeCustomerInvoiceService({
        list: authorize.pipe(
          Effect.flatMap((account) =>
            invoices
              .listForCustomer(account.dotyposCustomerId)
              .pipe(
                Effect.catch(() => failCustomerInvoicesLoad("invoice.read"))
              )
          )
        ),
        find,
        correctiveDocument: Effect.fnUntraced(function* (invoiceId: string) {
          const invoice = yield* find(invoiceId);
          if (!invoice.cancellation) {
            return yield* new CustomerInvoiceNotFoundError();
          }
          const document = yield* cancellations
            .loadCorrectiveDocument(invoice.id)
            .pipe(
              Effect.catch(() =>
                failCustomerInvoicesLoad("corrective-document.read")
              )
            );
          // A cancellation always has its corrective document; a missing one
          // can't be served, so it fails like an unreadable one.
          if (!document) {
            return yield* failCustomerInvoicesLoad("corrective-document.read");
          }
          return document;
        }),
      });
    })
  );

  /**
   * For the account the caller's `CurrentCustomerAccount` reads, such as one
   * built from a customer API request's own authentication.
   */
  static ForCurrentAccount = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(CustomerAccountLinkRepository.Live, AccountingStorage.Live)
    )
  );

  static Live = this.ForCurrentAccount.pipe(
    Layer.provide(CurrentCustomerAccount.Live)
  );
}
