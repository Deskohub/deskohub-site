import { FilePlus2 } from "lucide-react";
import { Suspense } from "react";
import { formatInvoiceTotal } from "@/features/accounting/invoice-settlement";
import { AdministrationLink as Link } from "@/features/administration/admin-link";
import { administrationHref } from "@/features/administration/administration-href";
import {
  AdministrationPage,
  AdministrationPageHeader,
  AdministrationTableCount,
  AdministrationTableToolbar,
  EmptyState,
  Pagination,
} from "@/features/administration/components";
import { formatAdministrationDateTime } from "@/features/administration/formatters";
import { m } from "@/features/administration/i18n";
import {
  AdministrationCollectionLoading,
  AdministrationCountLoading,
  AdministrationFiltersLoading,
} from "@/features/administration/loading";
import type { Locale } from "@/features/i18n";
import { getRequestLocale } from "@/features/i18n/server/request-locale";
import { Button } from "@/shared/components/ui/button";
import { InvoiceFilterForm, InvoiceSearch } from "./invoice-list-controls";
import { isUnreadableInvoiceListEntry } from "./invoice-list-entry";
import { invoiceListQuery, isInvoiceListFiltered } from "./invoice-list-query";
import {
  InvoiceAdministrationTable,
  type InvoiceAdministrationTableRow,
} from "./invoice-table";
import {
  type InvoiceAdministrationSearchParams,
  loadInvoiceAdministrationList,
} from "./page-data.server";

export async function InvoicesAdministrationScreen({
  searchParams,
}: {
  readonly searchParams: InvoiceAdministrationSearchParams;
}) {
  const locale = await getRequestLocale();
  const { invoices, query } = loadInvoiceAdministrationList(searchParams);
  return (
    <AdministrationPage>
      <AdministrationPageHeader
        actions={
          <Button asChild wrap>
            <Link href={administrationHref("/[locale]/admin/invoices/new")}>
              <FilePlus2 aria-hidden className="size-4" />{" "}
              {m.accountingInvoiceListNewInvoice({}, { locale })}
            </Link>
          </Button>
        }
        description={m.accountingInvoiceListDescription({}, { locale })}
        eyebrow={m.accountingInvoiceListEyebrow({}, { locale })}
        title={m.accountingInvoiceListTitle({}, { locale })}
      />
      <AdministrationTableToolbar
        count={
          <Suspense
            fallback={
              <AdministrationCountLoading
                label={m.accountingInvoiceListLoading({}, { locale })}
              />
            }
          >
            <InvoiceCount invoices={invoices} locale={locale} />
          </Suspense>
        }
        filters={
          <Suspense fallback={<AdministrationFiltersLoading fields={2} />}>
            <InvoiceFilters query={query} />
          </Suspense>
        }
        label={m.accountingInvoiceListTableControls({}, { locale })}
        search={
          <Suspense fallback={null}>
            <InvoiceSearchContent query={query} />
          </Suspense>
        }
      />
      <Suspense fallback={null}>
        <InvoiceSearchNotice locale={locale} query={query} />
      </Suspense>
      <Suspense
        fallback={
          <AdministrationCollectionLoading
            columns={8}
            label={m.accountingInvoiceListLoading({}, { locale })}
          />
        }
      >
        <InvoiceCollection invoices={invoices} locale={locale} query={query} />
      </Suspense>
    </AdministrationPage>
  );
}

type InvoiceList = ReturnType<typeof loadInvoiceAdministrationList>;

async function InvoiceCount({
  invoices,
  locale,
}: {
  readonly invoices: InvoiceList["invoices"];
  readonly locale: Locale;
}) {
  const count = (await invoices).total;
  return (
    <AdministrationTableCount
      count={count}
      label={m.accountingInvoiceListCount({ count }, { locale })}
    />
  );
}

async function InvoiceSearchContent({
  query,
}: {
  readonly query: InvoiceList["query"];
}) {
  return <InvoiceSearch query={await query} />;
}

async function InvoiceFilters({
  query,
}: {
  readonly query: InvoiceList["query"];
}) {
  return <InvoiceFilterForm query={await query} />;
}

/** Says which search the list answers, with a link that clears it. */
async function InvoiceSearchNotice({
  locale,
  query,
}: {
  readonly locale: Locale;
  readonly query: InvoiceList["query"];
}) {
  const resolved = await query;
  const { customerId, number, passId, reservationId } = resolved;
  const notice = number
    ? m.accountingInvoiceListNumberNotice({ number }, { locale })
    : (customerId && m.accountingInvoiceListCustomerNotice({}, { locale })) ||
      (reservationId &&
        m.accountingInvoiceListReservationNotice({}, { locale })) ||
      (passId && m.accountingInvoiceListPassNotice({}, { locale }));
  if (!notice) return null;
  return (
    <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-navy-blue/10 bg-white px-4 py-3 text-sm">
      <p className="min-w-0 wrap-anywhere">{notice}</p>
      <Link
        className="font-semibold hover:underline"
        href={invoiceListQuery.searchHref(resolved, {})}
      >
        {m.accountingInvoiceListSearchClear({}, { locale })}
      </Link>
    </div>
  );
}

async function InvoiceCollection({
  invoices,
  locale,
  query,
}: InvoiceList & { readonly locale: Locale }) {
  const [result, resolvedQuery] = await Promise.all([invoices, query]);
  if (result.items.length === 0) {
    return (
      <EmptyState
        message={(isInvoiceListFiltered(resolvedQuery)
          ? m.accountingInvoiceListFilteredEmpty
          : m.accountingInvoiceListEmpty)({}, { locale })}
      />
    );
  }
  return (
    <>
      <InvoiceAdministrationTable
        items={result.items.map((invoice): InvoiceAdministrationTableRow => {
          const issuedAtLabel = formatAdministrationDateTime(
            invoice.issuedAt,
            locale
          );
          return isUnreadableInvoiceListEntry(invoice)
            ? { ...invoice, issuedAtLabel }
            : {
                ...invoice,
                issuedAtLabel,
                totalLabel: formatInvoiceTotal(
                  { amount: invoice.total, currency: invoice.currency },
                  locale
                ),
                ...(invoice.cancellation === null &&
                  invoice.partialCredits &&
                  invoice.partialCredits.length > 0 &&
                  invoice.remainingAmount && {
                    remainingTotalLabel: formatInvoiceTotal(
                      {
                        amount: invoice.remainingAmount,
                        currency: invoice.currency,
                      },
                      locale
                    ),
                  }),
              };
        })}
        query={resolvedQuery}
      />
      <Pagination
        href={(page) => invoiceListQuery.href(resolvedQuery, { page })}
        locale={locale}
        page={result.page}
        pageCount={result.pageCount}
      />
    </>
  );
}
