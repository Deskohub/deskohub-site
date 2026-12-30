import { Download, FileDown, FileMinus } from "lucide-react";
import { Suspense, use } from "react";
import { AccountSectionPanel } from "@/features/account/components/shell/account-section-panel";
import type {
  CustomerInvoiceHistory,
  CustomerInvoiceHistoryItem,
} from "@/features/account/contracts";
import {
  type CustomerInvoiceStatus,
  getCustomerInvoiceStatus,
} from "@/features/accounting/customer-invoice";
import { type Locale, m } from "@/features/i18n";
import { Button } from "@/shared/components/ui/button";
import { Skeleton } from "@/shared/components/ui/skeleton";
import {
  StatusBadge,
  type StatusTone,
} from "@/shared/components/ui/status-badge";
import { cn } from "@/shared/utils";

/*
 * The billing section's own panel beside the billing form: the account's
 * issued invoices with a PDF download each and a CSV export of all of them.
 * A cancelled invoice stays listed, marked cancelled, with a download of the
 * corrective document beside its own unchanged PDF.
 * The history streams in after the page: the panel's title and a mounted
 * status region render at once, and two row-shaped skeletons hold the body
 * until the history resolves. Every text arrives formatted from the server.
 */

type InvoiceHistoryPanelProps = {
  /** The history, loaded apart from the page so it streams in on its own. */
  readonly history: Promise<CustomerInvoiceHistory>;
  readonly locale: Locale;
};

export function InvoiceHistoryPanel({
  history,
  locale,
}: InvoiceHistoryPanelProps) {
  return (
    <div className="min-w-0" data-slot="invoice-history">
      <AccountSectionPanel
        actions={
          <Suspense fallback={null}>
            <InvoiceExportLink history={history} locale={locale} />
          </Suspense>
        }
        title={m.accountBillingInvoiceHistoryTitle({}, { locale })}
      >
        <div className="sr-only" role="status">
          <Suspense fallback={m.accountBillingInvoiceLoading({}, { locale })}>
            <InvoiceHistoryLoaded history={history} />
          </Suspense>
        </div>
        <Suspense fallback={<InvoiceRowsSkeleton />}>
          <InvoiceHistoryBody history={history} locale={locale} />
        </Suspense>
      </AccountSectionPanel>
    </div>
  );
}

/** Empties the status region once the history has loaded. */
function InvoiceHistoryLoaded({
  history,
}: Pick<InvoiceHistoryPanelProps, "history">) {
  use(history);
  return null;
}

function InvoiceExportLink({ history, locale }: InvoiceHistoryPanelProps) {
  const loaded = use(history);
  return (
    loaded.kind === "populated" && (
      <Button asChild size="sm" variant="secondary" wrap>
        <a data-slot="invoice-export" download href={loaded.exportPath}>
          <FileDown aria-hidden="true" className="size-4 shrink-0" />
          <span className="min-w-0 break-words">
            {m.accountBillingExportInvoices({}, { locale })}
          </span>
        </a>
      </Button>
    )
  );
}

function InvoiceHistoryBody({ history, locale }: InvoiceHistoryPanelProps) {
  const loaded = use(history);
  if (loaded.kind === "populated") {
    return <InvoiceRows invoices={loaded.invoices} locale={locale} />;
  }

  return (
    <p
      className="min-w-0 break-words text-sm leading-6 text-secondary-foreground"
      data-slot={`invoice-history-${loaded.kind}`}
    >
      {{
        empty: m.accountBillingInvoiceEmpty,
        unavailable: m.accountBillingInvoiceHistoryUnavailable,
        failed: m.accountBillingInvoiceFailed,
      }[loaded.kind]({}, { locale })}
    </p>
  );
}

/*
 * One grid for the column labels and every row; the download column has a
 * fixed width so the labels line up with the cells. Below the container's
 * `@xl` width a row stacks: the invoice number on its own line, then two
 * columns with their own small labels; from `@xl` the shared column labels
 * replace them.
 */
const rowGridClassName =
  "grid min-w-0 grid-cols-2 gap-x-4 gap-y-3 @xl:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.25fr)_10rem] @xl:items-center @xl:gap-x-6";

const cellLabelClassName =
  "block text-xs font-semibold uppercase tracking-[0.06em] text-column-label @xl:sr-only";

function InvoiceRows({
  invoices,
  locale,
}: {
  readonly invoices: readonly CustomerInvoiceHistoryItem[];
  readonly locale: Locale;
}) {
  const labels = {
    number: m.accountBillingInvoiceColumnNumber({}, { locale }),
    issuedOn: m.accountBillingInvoiceColumnIssueDate({}, { locale }),
    total: m.accountBillingInvoiceColumnTotal({}, { locale }),
    status: m.accountBillingInvoiceColumnStatus({}, { locale }),
  };

  return (
    <div className="min-w-0">
      <div
        aria-hidden="true"
        className={cn(
          rowGridClassName,
          "border-b border-line-soft pb-3 text-xs font-semibold uppercase tracking-[0.06em] text-column-label @max-xl:hidden"
        )}
      >
        <span>{labels.number}</span>
        <span>{labels.issuedOn}</span>
        <span>{labels.total}</span>
        <span>{labels.status}</span>
      </div>
      <ul className="min-w-0 divide-y divide-line-soft">
        {invoices.map(
          ({
            correctiveDocument,
            display,
            invoice,
            partialCredits,
            pdfPath,
          }) => (
            <li
              className={cn(
                rowGridClassName,
                "py-4 first:pt-0 last:pb-0 @xl:first:pt-4"
              )}
              data-slot="invoice-row"
              key={invoice.id}
            >
              <div className="col-span-2 min-w-0 @xl:col-span-1">
                <span className={cellLabelClassName}>{labels.number}</span>
                <span className="block break-words font-semibold text-navy-blue">
                  {invoice.invoiceNumber}
                </span>
              </div>
              <div className="min-w-0 text-sm text-ink">
                <span className={cellLabelClassName}>{labels.issuedOn}</span>
                {display.issuedOn}
              </div>
              <div className="min-w-0 text-sm font-semibold text-navy-blue tabular-nums">
                <span className={cellLabelClassName}>{labels.total}</span>
                <span className="block">{display.total}</span>
                {display.creditedTotal && (
                  <span className="block text-xs font-normal text-secondary-foreground">
                    {m.accountBillingInvoiceColumnCreditedAmount(
                      {},
                      { locale }
                    )}
                    : {display.creditedTotal}
                  </span>
                )}
                {display.remainingTotal && (
                  <span className="block text-xs font-normal text-secondary-foreground">
                    {m.accountBillingInvoiceColumnRemainingAmount(
                      {},
                      { locale }
                    )}
                    : {display.remainingTotal}
                  </span>
                )}
              </div>
              <div className="col-span-2 min-w-0 @xl:col-span-1">
                <span className={cellLabelClassName}>{labels.status}</span>
                <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                  <StatusBadge
                    tone={
                      (
                        {
                          paid: "positive",
                          issued: "neutral",
                          due: "progress",
                          overdue: "attention",
                          cancelled: "neutral",
                        } as const satisfies Record<
                          CustomerInvoiceStatus,
                          StatusTone
                        >
                      )[getCustomerInvoiceStatus(invoice)]
                    }
                  >
                    {display.status}
                  </StatusBadge>
                  {display.partiallyCredited && (
                    <StatusBadge tone="progress">
                      {display.partiallyCredited}
                    </StatusBadge>
                  )}
                  {display.dueDate !== null && (
                    <span className="text-xs text-secondary-foreground">
                      {m.accountBillingInvoiceDueOn(
                        { date: display.dueDate },
                        { locale }
                      )}
                    </span>
                  )}
                </span>
              </div>
              <div className="col-span-2 flex min-w-0 flex-wrap gap-2 @xl:col-span-1 @xl:flex-col @xl:items-end @xl:justify-self-end">
                <Button asChild size="sm" variant="secondary" wrap>
                  <a data-slot="invoice-pdf" download href={pdfPath}>
                    <Download aria-hidden="true" className="size-4 shrink-0" />
                    <span className="min-w-0 break-words">
                      {m.accountBillingDownloadInvoice({}, { locale })}
                      <span className="sr-only"> {invoice.invoiceNumber}</span>
                    </span>
                  </a>
                </Button>
                {partialCredits?.map((credit) => (
                  <Button
                    asChild
                    key={credit.documentNumber}
                    size="sm"
                    variant="secondary"
                    wrap
                  >
                    <a
                      data-slot="invoice-partial-credit"
                      download
                      href={credit.pdfPath}
                    >
                      <FileMinus
                        aria-hidden="true"
                        className="size-4 shrink-0"
                      />
                      <span className="min-w-0 break-words">
                        {m.accountBillingDownloadPartialCredit(
                          { documentNumber: credit.documentNumber },
                          { locale }
                        )}
                      </span>
                    </a>
                  </Button>
                ))}
                {correctiveDocument && (
                  <Button asChild size="sm" variant="secondary" wrap>
                    <a
                      data-slot="invoice-corrective-document"
                      download
                      href={correctiveDocument.pdfPath}
                    >
                      <FileMinus
                        aria-hidden="true"
                        className="size-4 shrink-0"
                      />
                      <span className="min-w-0 break-words">
                        {m.accountBillingDownloadCorrectiveDocument(
                          {},
                          { locale }
                        )}
                        <span className="sr-only">
                          {" "}
                          {correctiveDocument.documentNumber}
                        </span>
                      </span>
                    </a>
                  </Button>
                )}
              </div>
            </li>
          )
        )}
      </ul>
    </div>
  );
}

/** Two rows in the history's own grid while it loads; hidden from readers. */
function InvoiceRowsSkeleton() {
  return (
    <ul
      aria-hidden="true"
      className="min-w-0 divide-y divide-line-soft"
      data-slot="invoice-history-skeleton"
    >
      {[0, 1].map((row) => (
        <li
          className={cn(rowGridClassName, "py-4 first:pt-0 last:pb-0")}
          key={row}
        >
          <Skeleton className="col-span-2 h-5 w-36 max-w-full @xl:col-span-1" />
          <Skeleton className="h-5 w-24 max-w-full" />
          <Skeleton className="h-5 w-20 max-w-full" />
          <div className="col-span-2 h-6 w-24 max-w-full overflow-hidden rounded-full @xl:col-span-1">
            <Skeleton className="h-full" />
          </div>
          <div className="col-span-2 h-9 w-36 max-w-full overflow-hidden rounded-full @xl:col-span-1 @xl:justify-self-end">
            <Skeleton className="h-full" />
          </div>
        </li>
      ))}
    </ul>
  );
}
