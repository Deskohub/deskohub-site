import "server-only";

import { Effect, Layer, Option, Schema } from "effect";
import { CurrentAdministrator } from "@/features/administrators/backend/current-administrator";
import {
  AdministrationRecordNotFound,
  runAdministrationPage,
} from "@/features/administrators/server/administration-request.server";
import { isLocale, type Locale } from "@/features/i18n";
import { getRequestLocale } from "@/features/i18n/server/request-locale";
import type { SearchParamsRecord } from "@/shared/utils/search-params";
import type { InvoiceAdministrationDetail } from "./invoice-administration.service";
import {
  getAdministrationInvoice,
  getAdministrationInvoiceCorrectiveDocumentPdf,
  getAdministrationInvoiceCreationDefaults,
  getAdministrationInvoicePartialCreditPdf,
  getAdministrationInvoicePdf,
  listAdministrationInvoices,
  openAdministrationInvoicePreview,
} from "./invoice-administration-transport.server";
import {
  type InvoiceRecordFilter,
  invoiceListQuery,
} from "./invoice-list-query";
import { invoicePreviewIdSchema } from "./invoice-preview-id";

export type InvoiceAdministrationSearchParams = Promise<SearchParamsRecord>;

const invoiceNotFound = () => Effect.fail(new AdministrationRecordNotFound());

/** The list's query and its page of invoices, which streams on its own. */
export const loadInvoiceAdministrationList = (
  searchParams: InvoiceAdministrationSearchParams
) => {
  const query = searchParams.then(invoiceListQuery.parse);
  const load = async () => {
    const locale = await getRequestLocale();
    return runAdministrationPage(
      "invoice-administration.list",
      Effect.promise(() => query).pipe(
        Effect.flatMap((resolved) =>
          listAdministrationInvoices(locale, resolved)
        )
      ),
      Layer.empty
    );
  };
  return { query, invoices: load() };
};

/** A record's `newest` invoices, or null when they can't be read. */
export const loadLinkedInvoices = async (
  record: InvoiceRecordFilter,
  newest: number
) => {
  const locale = await getRequestLocale();
  return runAdministrationPage(
    "invoice-administration.linked",
    listAdministrationInvoices(locale, {
      ...record,
      newest,
      sort: "issuedAt",
      direction: "desc",
    }).pipe(
      Effect.map(({ items }) => items),
      Effect.catch((error) =>
        Effect.logWarning("Linked invoices unavailable", {
          errorTag: error._tag,
        }).pipe(Effect.as(null))
      )
    ),
    Layer.empty
  );
};

export const loadInvoiceCreationPage = async () => {
  const locale = await getRequestLocale();
  return runAdministrationPage(
    "invoice-administration.creation-defaults",
    getAdministrationInvoiceCreationDefaults(locale),
    Layer.empty
  );
};

export const loadInvoiceAdministrationDetail = async (invoiceId: string) => {
  const locale = await getRequestLocale();
  return runAdministrationPage(
    "invoice-administration.get",
    getAdministrationInvoice(locale, invoiceId).pipe(
      Effect.catchTag("InvoiceAdministrationNotFoundError", invoiceNotFound)
    ),
    Layer.empty
  );
};

/**
 * The locale a Route Handler reads from its `[locale]` segment: Next does
 * not serve root params to Route Handlers.
 */
const routeLocale = (
  locale: string
): Effect.Effect<Locale, AdministrationRecordNotFound> =>
  isLocale(locale) ? Effect.succeed(locale) : invoiceNotFound();

export const loadInvoiceAdministrationPdf = (
  locale: string,
  invoiceId: string
) =>
  runAdministrationPage(
    "invoice-administration.pdf",
    routeLocale(locale).pipe(
      Effect.flatMap((routed) =>
        getAdministrationInvoicePdf(routed, invoiceId)
      ),
      Effect.catchTag("InvoiceAdministrationNotFoundError", invoiceNotFound)
    ),
    Layer.empty
  );

/**
 * A preview an administrator's AI agent kept, for that administrator only
 * and until it expires; anything else answers the administration 404.
 */
export const loadInvoicePreviewPdf = (locale: string, previewId: string) =>
  runAdministrationPage(
    "invoice-administration.preview-pdf",
    Effect.gen(function* () {
      const routed = yield* routeLocale(locale);
      const id = yield* Schema.decodeUnknownEffect(invoicePreviewIdSchema)(
        previewId
      ).pipe(Effect.mapError(() => new AdministrationRecordNotFound()));
      const administrator = yield* CurrentAdministrator;
      const preview = yield* openAdministrationInvoicePreview(routed, {
        previewId: id,
        administratorAccountId: administrator.accountId,
      });
      return yield* Option.match(preview, {
        onNone: invoiceNotFound,
        onSome: Effect.succeed,
      });
    }),
    Layer.empty
  );

export const loadInvoiceAdministrationCorrectiveDocumentPdf = (
  locale: string,
  invoiceId: string
) =>
  runAdministrationPage(
    "invoice-administration.corrective-document-pdf",
    routeLocale(locale).pipe(
      Effect.flatMap((routed) =>
        getAdministrationInvoiceCorrectiveDocumentPdf(routed, invoiceId)
      ),
      Effect.catchTag("InvoiceAdministrationNotFoundError", invoiceNotFound)
    ),
    Layer.empty
  );

export const loadInvoiceAdministrationPartialCreditPdf = (
  locale: string,
  invoiceId: string,
  creditNoteId: string
) =>
  runAdministrationPage(
    "invoice-administration.partial-credit-pdf",
    routeLocale(locale).pipe(
      Effect.flatMap((routed) =>
        getAdministrationInvoicePartialCreditPdf(
          routed,
          invoiceId,
          creditNoteId
        )
      ),
      Effect.catchTag("InvoiceAdministrationNotFoundError", invoiceNotFound)
    ),
    Layer.empty
  );

/** An invoice the detail page links to, by its number. */
export type InvoiceAdministrationChainLink = Pick<
  InvoiceAdministrationDetail,
  "id" | "invoiceNumber"
>;

/**
 * The invoice this one replaces and the one replacing it, as the Admin UI
 * links them: a hidden invoice is left out.
 */
export const loadInvoiceAdministrationChainLinks = async (
  invoice: Pick<
    InvoiceAdministrationDetail,
    "replacesInvoiceId" | "replacedByInvoiceId"
  >
) => {
  const locale = await getRequestLocale();
  const readLink = (invoiceId: string | null) =>
    invoiceId
      ? getAdministrationInvoice(locale, invoiceId).pipe(
          Effect.map(
            ({ id, invoiceNumber }): InvoiceAdministrationChainLink => ({
              id,
              invoiceNumber,
            })
          ),
          Effect.catchTag("InvoiceAdministrationNotFoundError", () =>
            Effect.succeed(null)
          )
        )
      : Effect.succeed(null);
  return runAdministrationPage(
    "invoice-administration.chain-links",
    Effect.all(
      [
        readLink(invoice.replacesInvoiceId),
        readLink(invoice.replacedByInvoiceId),
      ],
      { concurrency: "unbounded" }
    ).pipe(Effect.map(([replaces, replacedBy]) => ({ replaces, replacedBy }))),
    Layer.empty
  );
};
