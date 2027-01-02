import { Suspense } from "react";
import { formatInvoiceTotal } from "@/features/accounting/invoice-settlement";
import { AdministrationLink as Link } from "@/features/administration/admin-link";
import { administrationHref } from "@/features/administration/administration-href";
import { AdministrationDetailSection } from "@/features/administration/detail-components";
import { formatAdministrationDateTime } from "@/features/administration/formatters";
import { m } from "@/features/administration/i18n";
import type { Locale } from "@/features/i18n";
import { isUnreadableInvoiceListEntry } from "./invoice-list-entry";
import {
  type InvoiceRecordFilter,
  invoiceListQuery,
} from "./invoice-list-query";
import { InvoiceStatusBadges } from "./invoice-status-badges";
import { loadLinkedInvoices } from "./page-data.server";

/** How many invoices a record's page shows before the invoice list takes over. */
const shownInvoices = 5;

/**
 * The newest invoices of a customer, reservation or pass on its own page,
 * with a link to all of them in the invoice list. It loads apart from the
 * page, which stays usable when the invoices can't be read.
 */
export function LinkedInvoices({
  locale,
  record,
}: {
  readonly locale: Locale;
  readonly record: InvoiceRecordFilter;
}) {
  return (
    <AdministrationDetailSection
      title={m.accountingInvoiceListTitle({}, { locale })}
    >
      <Suspense
        fallback={
          <p className="text-sm text-navy-blue/60" role="status">
            {m.accountingInvoiceLinkedLoading({}, { locale })}
          </p>
        }
      >
        <LinkedInvoiceList locale={locale} record={record} />
      </Suspense>
    </AdministrationDetailSection>
  );
}

async function LinkedInvoiceList({
  locale,
  record,
}: {
  readonly locale: Locale;
  readonly record: InvoiceRecordFilter;
}) {
  const invoices = await loadLinkedInvoices(record);
  if (invoices?.length === 0) {
    return (
      <p className="text-sm text-navy-blue/60">
        {m.accountingInvoiceLinkedEmpty({}, { locale })}
      </p>
    );
  }
  return (
    <>
      {invoices ? (
        <ul className="space-y-4 text-sm">
          {invoices.slice(0, shownInvoices).map((invoice) => (
            <li className="space-y-1" key={invoice.id}>
              {isUnreadableInvoiceListEntry(invoice) ? (
                <>
                  <p className="font-semibold">{invoice.invoiceNumber}</p>
                  <p className="text-navy-blue/60">
                    {m.accountingInvoiceDocumentUnavailable({}, { locale })}
                  </p>
                </>
              ) : (
                <>
                  <div className="flex flex-wrap justify-between gap-x-3">
                    <Link
                      className="font-semibold wrap-anywhere underline decoration-navy-blue/20 underline-offset-4 hover:decoration-navy-blue"
                      href={administrationHref(
                        "/[locale]/admin/invoices/[invoiceId]",
                        { invoiceId: invoice.id }
                      )}
                    >
                      {invoice.invoiceNumber}
                    </Link>
                    <span className="font-mono tabular-nums">
                      {formatInvoiceTotal(
                        { amount: invoice.total, currency: invoice.currency },
                        locale
                      )}
                    </span>
                  </div>
                  <InvoiceStatusBadges invoice={invoice} />
                </>
              )}
              <p className="text-xs text-navy-blue/60">
                {m.accountingInvoiceIssuedOn(
                  {
                    issuedAt: formatAdministrationDateTime(
                      invoice.issuedAt,
                      locale
                    ),
                  },
                  { locale }
                )}
              </p>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-navy-blue/60" role="status">
          {m.accountingInvoiceLinkedUnavailable({}, { locale })}
        </p>
      )}
      <Link
        className="mt-4 inline-flex min-h-11 items-center text-sm font-semibold hover:underline xl:min-h-0"
        href={invoiceListQuery.href(record)}
      >
        {m.accountingInvoiceLinkedAll({}, { locale })}
      </Link>
    </>
  );
}
