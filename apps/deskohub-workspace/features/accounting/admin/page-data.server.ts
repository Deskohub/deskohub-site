import "server-only";

import { Effect, Layer, Option, Schema } from "effect";
import { CurrentAdministrator } from "@/features/administrators/backend/current-administrator";
import {
  AdministrationRecordNotFound,
  runAdministrationPage,
} from "@/features/administrators/server/administration-request.server";
import { getRequestLocale } from "@/features/i18n/server/request-locale";
import type { SearchParamsRecord } from "@/shared/utils/search-params";
import type { InvoiceAdministrationDetail } from "./invoice-administration.service";
import {
  getAdministrationInvoice,
  getAdministrationInvoiceCorrectiveDocumentPdf,
  getAdministrationInvoiceCreationDefaults,
  getAdministrationInvoicePdf,
  listAdministrationInvoices,
  openAdministrationInvoicePreview,
} from "./invoice-administration-transport.server";
import { invoiceListQuery } from "./invoice-list-query";
import { invoicePreviewIdSchema } from "./invoice-preview-id";

export type InvoiceAdministrationSearchParams = Promise<SearchParamsRecord>;

const invoiceNotFound = () => Effect.fail(new AdministrationRecordNotFound());

export const loadInvoiceAdministrationList = async (
  searchParams: InvoiceAdministrationSearchParams
) => {
  const locale = await getRequestLocale();
  return runAdministrationPage(
    "invoice-administration.list",
    Effect.gen(function* () {
      const query = invoiceListQuery.parse(
        yield* Effect.promise(() => searchParams)
      );
      return {
        items: yield* listAdministrationInvoices(locale, query),
        query,
      };
    }),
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

export const loadInvoiceAdministrationPdf = async (invoiceId: string) => {
  const locale = await getRequestLocale();
  return runAdministrationPage(
    "invoice-administration.pdf",
    getAdministrationInvoicePdf(locale, invoiceId).pipe(
      Effect.catchTag("InvoiceAdministrationNotFoundError", invoiceNotFound)
    ),
    Layer.empty
  );
};

/**
 * A preview an administrator's AI agent kept, for that administrator only
 * and until it expires; anything else answers the administration 404.
 */
export const loadInvoicePreviewPdf = async (previewId: string) => {
  const locale = await getRequestLocale();
  return runAdministrationPage(
    "invoice-administration.preview-pdf",
    Effect.gen(function* () {
      const id = yield* Schema.decodeUnknownEffect(invoicePreviewIdSchema)(
        previewId
      ).pipe(Effect.mapError(() => new AdministrationRecordNotFound()));
      const administrator = yield* CurrentAdministrator;
      const preview = yield* openAdministrationInvoicePreview(locale, {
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
};

export const loadInvoiceAdministrationCorrectiveDocumentPdf = async (
  invoiceId: string
) => {
  const locale = await getRequestLocale();
  return runAdministrationPage(
    "invoice-administration.corrective-document-pdf",
    getAdministrationInvoiceCorrectiveDocumentPdf(locale, invoiceId).pipe(
      Effect.catchTag("InvoiceAdministrationNotFoundError", invoiceNotFound)
    ),
    Layer.empty
  );
};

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
