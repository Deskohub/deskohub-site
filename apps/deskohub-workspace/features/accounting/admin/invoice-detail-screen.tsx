import { Suspense } from "react";
import {
  formatInvoiceTotal,
  InvoiceSettlement,
} from "@/features/accounting/invoice-settlement";
import { AdministrationLink as Link } from "@/features/administration/admin-link";
import {
  administrationHref,
  localizeAdministrationHref,
} from "@/features/administration/administration-href";
import {
  AdministrationDetailSection,
  AdministrationPage,
  AdministrationPageHeader,
} from "@/features/administration/components";
import {
  formatAdministrationDateTime,
  formatAdministrationPlainDate,
} from "@/features/administration/formatters";
import { m } from "@/features/administration/i18n";
import { AdministrationRouteLoading } from "@/features/administration/loading";
import type { Locale } from "@/features/i18n";
import { getRequestLocale } from "@/features/i18n/server/request-locale";
import { StatusBadge } from "@/shared/components/ui/status-badge";
import type {
  InvoiceAdministrationCancellation,
  InvoiceAdministrationDetail,
  InvoiceAdministrationPartialCredit,
} from "./invoice-administration.service";
import {
  InvoiceCancellationActions,
  InvoiceDeliverySummary,
  InvoiceDetailActions,
  InvoicePartialCreditNoticesRetry,
} from "./invoice-detail";
import {
  getInvoiceCancellationActorLabel,
  getInvoiceCancellationCauseLabel,
  getInvoiceCancellationChannelLabel,
  getInvoiceChannelLabel,
  getInvoicePartialCreditCauseLabel,
  getInvoiceSourceLabel,
} from "./invoice-display";
import { InvoiceStatusBadges } from "./invoice-status-badges";
import {
  type InvoiceAdministrationChainLink,
  loadInvoiceAdministrationChainLinks,
  loadInvoiceAdministrationDetail,
} from "./page-data.server";

export async function InvoiceAdministrationDetailScreen({
  params,
}: {
  readonly params: Promise<{ readonly invoiceId: string }>;
}) {
  const locale = await getRequestLocale();
  return (
    <Suspense fallback={<AdministrationRouteLoading />}>
      <InvoiceDetailContent locale={locale} params={params} />
    </Suspense>
  );
}

async function InvoiceDetailContent({
  locale,
  params,
}: {
  readonly locale: Locale;
  readonly params: Promise<{ readonly invoiceId: string }>;
}) {
  const { invoiceId } = await params;
  const invoice = await loadInvoiceAdministrationDetail(invoiceId);
  const chain = await loadInvoiceAdministrationChainLinks(invoice);
  const remainingAmountLabel =
    invoice.cancellation === null &&
    invoice.partialCredits &&
    invoice.partialCredits.length > 0 &&
    invoice.remainingAmount
      ? formatInvoiceTotal(
          {
            amount: invoice.remainingAmount,
            currency: invoice.currency,
          },
          locale
        )
      : undefined;
  return (
    <AdministrationPage>
      <AdministrationPageHeader
        actions={
          <InvoiceDetailActions
            invoice={invoice}
            remainingAmountLabel={remainingAmountLabel}
          />
        }
        description={m.accountingInvoiceDetailDescription(
          {
            customerName: invoice.customerName,
            total: formatInvoiceTotal(
              { amount: invoice.total, currency: invoice.currency },
              locale
            ),
          },
          { locale }
        )}
        eyebrow={m.accountingInvoiceDetailEyebrow({}, { locale })}
        title={invoice.invoiceNumber}
      />
      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_22rem]">
        <section className="overflow-hidden rounded-2xl border border-navy-blue/10 bg-white">
          {/* The PDF reflects recorded payment and partial credits, so reload when either changes. */}
          <iframe
            className="h-[75vh] min-h-160 w-full"
            key={`${invoice.settlement._tag}:${invoice.partialCredits?.length ?? 0}`}
            src={localizeAdministrationHref(invoice.pdfUrl, locale)}
            title={m.accountingInvoiceDetailPdfTitle(
              { invoiceNumber: invoice.invoiceNumber },
              { locale }
            )}
          />
        </section>
        <div className="space-y-6">
          {invoice.cancellation && (
            <InvoiceCancellationSection
              cancellation={invoice.cancellation}
              invoice={invoice}
              locale={locale}
            />
          )}
          {invoice.partialCredits && invoice.partialCredits.length > 0 && (
            <InvoicePartialCreditsSection
              invoice={invoice}
              locale={locale}
              partialCredits={invoice.partialCredits}
            />
          )}
          <AdministrationDetailSection
            title={m.accountingInvoiceDetailPaymentSection({}, { locale })}
          >
            <dl className="space-y-3 text-sm">
              <div>
                <dt className="text-navy-blue/60">
                  {m.accountingInvoiceDetailStatus({}, { locale })}
                </dt>
                <dd className="mt-1">
                  <InvoiceStatusBadges invoice={invoice} />
                </dd>
              </div>
              {remainingAmountLabel && (
                <div>
                  <dt className="text-navy-blue/60">
                    {m.accountingInvoicePartialCreditRemaining({}, { locale })}
                  </dt>
                  <dd className="font-mono font-semibold tabular-nums">
                    {remainingAmountLabel}
                  </dd>
                </div>
              )}
              {InvoiceSettlement.$is("PaymentRequested")(
                invoice.settlement
              ) && (
                <div>
                  <dt className="text-navy-blue/60">
                    {m.accountingInvoiceDetailDueDate({}, { locale })}
                  </dt>
                  <dd className="font-semibold">
                    {formatAdministrationPlainDate(
                      invoice.settlement.dueDate,
                      locale
                    )}
                  </dd>
                </div>
              )}
              {invoice.paidOn && (
                <div>
                  <dt className="text-navy-blue/60">
                    {m.accountingInvoiceDetailPaidOn({}, { locale })}
                  </dt>
                  <dd className="font-semibold">
                    {formatAdministrationPlainDate(invoice.paidOn, locale)}
                  </dd>
                </div>
              )}
            </dl>
          </AdministrationDetailSection>
          <AdministrationDetailSection
            title={m.accountingInvoiceDetailDeliverySection({}, { locale })}
          >
            <InvoiceDeliverySummary delivery={invoice.delivery} />
          </AdministrationDetailSection>
          <AdministrationDetailSection
            title={m.accountingInvoiceDetailProvenanceSection({}, { locale })}
          >
            <dl className="space-y-3 text-sm">
              <div>
                <dt className="text-navy-blue/60">
                  {m.accountingInvoiceDetailSource({}, { locale })}
                </dt>
                <dd className="font-semibold">
                  {getInvoiceSourceLabel(invoice, locale)}
                </dd>
              </div>
              <div>
                <dt className="text-navy-blue/60">
                  {m.accountingInvoiceDetailActor({}, { locale })}
                </dt>
                <dd className="font-semibold">
                  {invoice.actor ??
                    m.accountingInvoiceSourceLegacy({}, { locale })}
                </dd>
              </div>
              <div>
                <dt className="text-navy-blue/60">
                  {m.accountingInvoiceDetailIssued({}, { locale })}
                </dt>
                <dd className="font-semibold">
                  {formatAdministrationDateTime(invoice.issuedAt, locale)}
                </dd>
              </div>
              {chain.replaces && (
                <InvoiceChainFact
                  label={m.accountingInvoiceDetailReplaces({}, { locale })}
                  link={chain.replaces}
                />
              )}
              {chain.replacedBy && (
                <InvoiceChainFact
                  label={m.accountingInvoiceDetailReplacedBy({}, { locale })}
                  link={chain.replacedBy}
                />
              )}
            </dl>
          </AdministrationDetailSection>
        </div>
      </div>
    </AdministrationPage>
  );
}

/** Links a related invoice the Admin UI still shows. */
function InvoiceChainFact({
  label,
  link,
}: {
  readonly label: string;
  readonly link: InvoiceAdministrationChainLink;
}) {
  return (
    <div>
      <dt className="text-navy-blue/60">{label}</dt>
      <dd className="font-semibold">
        <Link
          className="underline underline-offset-4"
          href={administrationHref("/[locale]/admin/invoices/[invoiceId]", {
            invoiceId: link.id,
          })}
        >
          {link.invoiceNumber}
        </Link>
      </dd>
    </div>
  );
}

/**
 * A cancelled invoice's cancellation: when, by whom, through which channel
 * and why, its credit note, the notices, and hiding the invoice.
 */
function InvoiceCancellationSection({
  cancellation,
  invoice,
  locale,
}: {
  readonly cancellation: InvoiceAdministrationCancellation;
  readonly invoice: InvoiceAdministrationDetail;
  readonly locale: Locale;
}) {
  const facts = [
    {
      label: m.accountingInvoiceCancellationCancelledAt({}, { locale }),
      value: formatAdministrationDateTime(cancellation.cancelledAt, locale),
    },
    {
      label: m.accountingInvoiceCancellationActor({}, { locale }),
      value: getInvoiceCancellationActorLabel(cancellation, locale),
    },
    {
      label: m.accountingInvoiceCancellationChannel({}, { locale }),
      value: getInvoiceCancellationChannelLabel(cancellation, locale),
    },
    {
      label: m.accountingInvoiceCancellationCause({}, { locale }),
      value: getInvoiceCancellationCauseLabel(cancellation, locale),
    },
  ];
  return (
    <AdministrationDetailSection
      title={m.accountingInvoiceCancellationSection({}, { locale })}
    >
      <div className="space-y-4">
        <dl className="space-y-3 text-sm">
          {facts.map((fact) => (
            <div key={fact.label}>
              <dt className="text-navy-blue/60">{fact.label}</dt>
              <dd className="font-semibold">{fact.value}</dd>
            </div>
          ))}
          <div>
            <dt className="text-navy-blue/60">
              {m.accountingInvoiceCancellationCreditNote({}, { locale })}
            </dt>
            <dd className="font-semibold">
              <a
                className="underline underline-offset-4"
                download
                href={localizeAdministrationHref(
                  cancellation.correctiveDocumentPdfUrl,
                  locale
                )}
              >
                {cancellation.correctiveDocumentNumber}
              </a>
            </dd>
          </div>
        </dl>
        <InvoiceCancellationActions
          invoice={{
            id: invoice.id,
            invoiceNumber: invoice.invoiceNumber,
            cancellation,
          }}
        />
      </div>
    </AdministrationDetailSection>
  );
}

/** Partial credit notes reducing an invoice without cancelling it in full. */
function InvoicePartialCreditsSection({
  invoice,
  locale,
  partialCredits,
}: {
  readonly invoice: InvoiceAdministrationDetail;
  readonly locale: Locale;
  readonly partialCredits: readonly InvoiceAdministrationPartialCredit[];
}) {
  return (
    <AdministrationDetailSection
      title={m.accountingInvoicePartialCreditsSection({}, { locale })}
    >
      <div className="space-y-4">
        <ul className="space-y-4">
          {partialCredits.map((credit) => (
            <li
              className="space-y-3 rounded-xl border border-navy-blue/10 p-4 text-sm"
              key={credit.id}
            >
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <a
                  className="font-semibold underline underline-offset-4"
                  download
                  href={localizeAdministrationHref(credit.pdfUrl, locale)}
                >
                  {credit.documentNumber}
                </a>
                <span className="font-mono font-semibold tabular-nums">
                  {formatInvoiceTotal(
                    {
                      amount: `-${credit.creditedAmount}`,
                      currency: credit.currency,
                    },
                    locale
                  )}
                </span>
              </div>
              <dl className="space-y-2">
                <div>
                  <dt className="text-navy-blue/60">
                    {m.accountingInvoicePartialCreditIssuedAt({}, { locale })}
                  </dt>
                  <dd className="font-semibold">
                    {formatAdministrationDateTime(credit.issuedAt, locale)}
                  </dd>
                </div>
                <div>
                  <dt className="text-navy-blue/60">
                    {m.accountingInvoicePartialCreditActor({}, { locale })}
                  </dt>
                  <dd className="font-semibold">
                    {credit.actor ??
                      m.accountingInvoiceCancellationActorCustomerWithdrawal(
                        {},
                        { locale }
                      )}
                  </dd>
                </div>
                <div>
                  <dt className="text-navy-blue/60">
                    {m.accountingInvoiceCancellationChannel({}, { locale })}
                  </dt>
                  <dd className="font-semibold">
                    {getInvoiceChannelLabel(credit.source, locale)}
                  </dd>
                </div>
                <div>
                  <dt className="text-navy-blue/60">
                    {m.accountingInvoiceCancellationCause({}, { locale })}
                  </dt>
                  <dd className="font-semibold">
                    {getInvoicePartialCreditCauseLabel(credit.cause, locale)}
                  </dd>
                </div>
              </dl>
              <dl className="grid grid-cols-2 gap-2">
                {(["customer", "internal"] as const).map((audience) => (
                  <div key={audience}>
                    <dt className="text-xs text-navy-blue/60">
                      {{
                        customer: m.accountingInvoiceDeliveryAudienceCustomer,
                        internal: m.accountingInvoiceDeliveryAudienceInternal,
                      }[audience]({}, { locale })}
                    </dt>
                    <dd className="mt-1">
                      <StatusBadge
                        tone={
                          (
                            {
                              accepted: "positive",
                              failed: "attention",
                              not_owed: "neutral",
                              processing: "neutral",
                            } as const
                          )[credit.notices[audience]]
                        }
                      >
                        {{
                          accepted: m.accountingInvoiceDeliveryStatusAccepted,
                          failed: m.accountingInvoiceDeliveryStatusFailed,
                          not_owed:
                            m.accountingInvoiceCancellationNoticeNotOwed,
                          processing:
                            m.accountingInvoiceDeliveryStatusProcessing,
                        }[credit.notices[audience]]({}, { locale })}
                      </StatusBadge>
                    </dd>
                  </div>
                ))}
              </dl>
            </li>
          ))}
        </ul>
        <InvoicePartialCreditNoticesRetry
          invoiceId={invoice.id}
          partialCredits={partialCredits}
        />
      </div>
    </AdministrationDetailSection>
  );
}
