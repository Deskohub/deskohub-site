"use client";

import { FileX } from "lucide-react";
import { m } from "@/features/administration/i18n";
import { StatusBadge } from "@/shared/components/ui/status-badge";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import type {
  InvoiceAdministrationDetail,
  InvoiceAdministrationListItem,
} from "./invoice-administration.service";
import { getInvoicePaymentStatusLabel } from "./invoice-display";

function InvoicePaymentStatusBadge({
  status,
}: {
  readonly status: InvoiceAdministrationDetail["paymentStatus"];
}) {
  const locale = useRouteLocale();
  return (
    <StatusBadge
      tone={
        (
          {
            paid: "positive",
            issued: "neutral",
            due: "attention",
            overdue: "attention",
          } as const
        )[status]
      }
    >
      {getInvoicePaymentStatusLabel(status, locale)}
    </StatusBadge>
  );
}

/** The payment status, and beside it whether the invoice was cancelled or partially credited. */
export function InvoiceStatusBadges({
  invoice,
}: {
  readonly invoice: Pick<
    InvoiceAdministrationListItem,
    "paymentStatus" | "cancellation" | "partialCredits"
  >;
}) {
  const locale = useRouteLocale();
  const hasPartialCredits =
    invoice.cancellation === null && (invoice.partialCredits?.length ?? 0) > 0;
  return (
    <span className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-1">
      <InvoicePaymentStatusBadge status={invoice.paymentStatus} />
      {invoice.cancellation && (
        <StatusBadge tone="neutral">
          <FileX aria-hidden className="size-3.5" />{" "}
          {m.accountingInvoiceCancelledBadge({}, { locale })}
        </StatusBadge>
      )}
      {hasPartialCredits && (
        <StatusBadge tone="attention">
          {m.accountingInvoicePartiallyCreditedBadge({}, { locale })}
        </StatusBadge>
      )}
    </span>
  );
}
