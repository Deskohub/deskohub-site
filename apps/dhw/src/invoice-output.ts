import type {
  AdministrationInvoiceArchiveResultType,
  AdministrationInvoiceCancellationInputType,
  AdministrationInvoiceCancellationPlanType,
  AdministrationInvoiceCancellationResultType,
  AdministrationInvoiceCancellationType,
  AdministrationInvoiceListItemType,
  AdministrationInvoiceNoticesType,
  AdministrationInvoicePartialCreditInputType,
  AdministrationInvoicePartialCreditResultType,
  AdministrationInvoicePartialCreditType,
  AdministrationInvoicePaymentResultType,
  AdministrationInvoiceRetryResultType,
  AdministrationPassProductType,
  AdministrationReservationCancellationResultType,
  AdministrationReservationDetailType,
  AdministrationReservationRestorationResultType,
} from "@deskohub/workspace-admin-api";
import { planReservationChange } from "./reservation-change-output";

const passProductLabels = {
  "entry-pack": "Entry pack",
  unlimited: "Unlimited pass",
} as const satisfies Record<AdministrationPassProductType, string>;

/** Where the invoice came from; a pass purchase is named by its product. */
export const getInvoiceSourceLabel = ({
  passProduct,
  source,
}: Pick<AdministrationInvoiceListItemType, "passProduct" | "source">) =>
  passProduct === null ? source : `${passProductLabels[passProduct]} purchase`;

/**
 * What an invoice cancellation does beyond issuing the corrective document:
 * each one the operator is shown is one the request confirms.
 */
export type InvoiceCancellationConsequence =
  | "customer_notice"
  | "reservation_cancellation";

export type InvoiceCancellationFlags = {
  readonly sendCancellationEmail: boolean;
  readonly eventDate?: string;
};

/**
 * Plans an invoice cancellation from the invoice's cancellation plan and, for
 * an invoice that cancels its reservation, the reservation's detail. The
 * prompt and the request come from the same consequences, so the request
 * confirms exactly what the prompt showed.
 */
export const planInvoiceCancellation = ({
  invoiceNumber,
  plan,
  reservation,
  flags,
}: {
  readonly invoiceNumber: string;
  readonly plan: AdministrationInvoiceCancellationPlanType;
  readonly reservation: AdministrationReservationDetailType | null;
  readonly flags: InvoiceCancellationFlags;
}): {
  readonly consequences: ReadonlyArray<InvoiceCancellationConsequence>;
  readonly input: AdministrationInvoiceCancellationInputType;
  readonly prompt: string;
} => {
  const consequences: InvoiceCancellationConsequence[] = [];
  if (plan.customerNotice === "owed") consequences.push("customer_notice");
  if (plan.reservation === "cancels_reservation" && reservation !== null)
    consequences.push("reservation_cancellation");

  const change = reservation && planReservationChange(reservation);

  const describe = (consequence: InvoiceCancellationConsequence) => {
    if (consequence === "customer_notice")
      return "The invoice was sent to the customer, so they will be emailed a cancellation notice with the credit note.";
    return [
      "This also cancels the invoice's reservation in Dotypos. Paid online payments will be marked as needing a refund; no refund is issued automatically.",
      ...(change?.lines ?? []),
      ...(reservation?.paymentFacts?.funding === "paid"
        ? [
            "These amounts are what was paid for the reservation, not the invoice's balance.",
          ]
        : []),
      flags.sendCancellationEmail
        ? "The customer will be emailed that the reservation was cancelled."
        : "The customer won't be emailed that the reservation was cancelled.",
    ].join("\n");
  };

  return {
    consequences,
    input: {
      confirmedCustomerNotice: consequences.includes("customer_notice"),
      ...(flags.eventDate !== undefined && { eventDate: flags.eventDate }),
      ...(consequences.includes("reservation_cancellation") && {
        reservation: {
          sendCancellationEmail: flags.sendCancellationEmail,
          ...change?.input,
        },
      }),
    },
    prompt: [
      `Cancel invoice ${invoiceNumber}? A credit note will be issued for it, and Deskohub's accounting will be emailed a copy.`,
      ...(flags.eventDate !== undefined
        ? [`Accounting event date: ${flags.eventDate}.`]
        : []),
      ...(plan.passStaysActive === null
        ? []
        : [
            `This invoice bills an active ${passProductLabels[plan.passStaysActive]}. The pass stays active, and its invoice can't be issued again automatically; a replacement has to be created by hand.`,
          ]),
      ...consequences.map(describe),
    ].join("\n"),
  };
};

/**
 * The invoice consequence of cancelling a reservation, from its detail: a
 * live invoice is cancelled with it. The prompt lines and the confirmation
 * come from the same reading.
 */
export const planReservationInvoiceConsequences = (
  invoice: AdministrationReservationDetailType["invoice"]
) => {
  const live = invoice?.state === "live";
  const customerNotice = live && invoice?.customerNotice === "owed";
  return {
    confirmedConsequences: { invoice: live, customerNotice },
    lines: live
      ? [
          `Its invoice ${invoice.invoiceNumber} will be cancelled with a credit note.`,
          ...(customerNotice
            ? [
                "The invoice was sent to the customer, so they will be emailed a cancellation notice.",
              ]
            : []),
        ]
      : [],
  };
};

const noticeLabel = (state: AdministrationInvoiceNoticesType["customer"]) =>
  ({
    not_owed: "not owed",
    processing: "sending",
    accepted: "sent",
    failed: "failed",
  })[state] satisfies string;

export const formatInvoiceNotices = (
  notices: AdministrationInvoiceNoticesType
) =>
  `Cancellation notices: customer ${noticeLabel(notices.customer)} · internal ${noticeLabel(notices.internal)}`;

/** The invoice's standing for list rows: live, partially credited, cancelled, or archived. */
export const getInvoiceStateLabel = (
  invoice: Pick<
    AdministrationInvoiceListItemType,
    "archivedAt" | "cancellation" | "partialCredits"
  >
) => {
  if (invoice.archivedAt !== null) return "Cancelled, archived";
  if (invoice.cancellation !== null) return "Cancelled";
  return (invoice.partialCredits?.length ?? 0) > 0
    ? "Partially credited"
    : "Live";
};

export const formatInvoiceCancellation = (
  cancellation: AdministrationInvoiceCancellationType
) =>
  [
    cancellation.initiatedBy === "customer_withdrawal"
      ? `Cancelled ${cancellation.cancelledAt} by customer withdrawal · credit note ${cancellation.correctiveDocumentNumber}`
      : `Cancelled ${cancellation.cancelledAt} by ${cancellation.actor} via ${cancellation.source} (${cancellation.cause}) · credit note ${cancellation.correctiveDocumentNumber}`,
    formatInvoiceNotices(cancellation.notices),
  ].join("\n");

export const formatInvoicePartialCredit = (
  credit: AdministrationInvoicePartialCreditType
) =>
  [
    credit.source === "customer-withdrawal"
      ? `Partial credit ${credit.documentNumber} (${credit.id}) · -${credit.creditedAmount} ${credit.currency} · ${credit.issuedAt} by customer withdrawal`
      : `Partial credit ${credit.documentNumber} (${credit.id}) · -${credit.creditedAmount} ${credit.currency} · ${credit.issuedAt} by ${credit.actor ?? "staff"} via ${credit.source} (${credit.cause})`,
    `Credit note notices: customer ${noticeLabel(credit.notices.customer)} · internal ${noticeLabel(credit.notices.internal)}`,
  ].join("\n");

export const planInvoicePartialCredit = ({
  invoiceNumber,
  currency,
  creditedAmount,
  eventDate,
  requestId,
  plan,
}: {
  readonly invoiceNumber: string;
  readonly currency: string;
  readonly creditedAmount: string;
  readonly eventDate?: string;
  readonly requestId?: string;
  readonly plan: AdministrationInvoiceCancellationPlanType;
}): {
  readonly input: AdministrationInvoicePartialCreditInputType;
  readonly prompt: string;
} => {
  const customerNotice = plan.customerNotice === "owed";
  return {
    input: {
      amount: creditedAmount,
      confirmedCustomerNotice: customerNotice,
      ...(eventDate !== undefined && { eventDate }),
      requestId: requestId ?? crypto.randomUUID(),
    },
    prompt: [
      `Issue a partial credit note of ${creditedAmount} ${currency} against invoice ${invoiceNumber}? The invoice stays valid for its remaining balance, and Deskohub's accounting will be emailed a copy.`,
      ...(eventDate !== undefined
        ? [`Accounting event date: ${eventDate}.`]
        : []),
      ...(plan.remainingAmount
        ? [`Current remaining balance: ${plan.remainingAmount} ${currency}.`]
        : []),
      ...(customerNotice
        ? [
            "The invoice was sent to the customer, so they will be emailed the partial credit note.",
          ]
        : []),
    ].join("\n"),
  };
};

export const formatInvoicePartialCreditOutput = (
  invoiceNumber: string,
  result: AdministrationInvoicePartialCreditResultType
) => {
  const { partialCredit } = result;
  return [
    result.outcome === "credited"
      ? `Issued partial credit note ${partialCredit.documentNumber} (${partialCredit.id}) for ${partialCredit.creditedAmount} ${partialCredit.currency} against invoice ${invoiceNumber}.`
      : `Partial credit note ${partialCredit.documentNumber} (${partialCredit.id}) was already issued for invoice ${invoiceNumber}.`,
    `Credit note notices: customer ${noticeLabel(partialCredit.notices.customer)} · internal ${noticeLabel(partialCredit.notices.internal)}`,
    ...retryHint(result.invoiceId, partialCredit.notices),
  ].join("\n");
};

const retryHint = (
  invoiceId: string,
  notices: AdministrationInvoiceNoticesType
) =>
  notices.needsAttention
    ? [`A notice wasn't sent; retry it with dhw invoices resend ${invoiceId}.`]
    : [];

export const formatInvoiceCancellationOutput = (
  invoiceNumber: string,
  result: AdministrationInvoiceCancellationResultType
) => {
  const { cancellation, reservation } = result;
  return [
    result.outcome === "cancelled"
      ? `Cancelled invoice ${invoiceNumber} with credit note ${cancellation.correctiveDocumentNumber}.`
      : `Invoice ${invoiceNumber} was already cancelled with credit note ${cancellation.correctiveDocumentNumber}.`,
    ...(reservation === null
      ? []
      : [
          `Reservation ${reservation.reservationId} ${reservation.outcome === "cancelled" ? "was cancelled with it" : "was already cancelled"}; ${
            {
              failed: "its cancellation email could not be sent.",
              not_requested: "the customer wasn't emailed about it.",
              sent: "the customer was emailed about it.",
            }[reservation.email]
          }`,
        ]),
    formatInvoiceNotices(cancellation.notices),
    ...retryHint(result.invoiceId, cancellation.notices),
  ].join("\n");
};

/** The invoice consequence of a reservation cancellation, for its output. */
export const formatReservationInvoiceOutput = (
  invoice: AdministrationReservationCancellationResultType["invoice"]
) =>
  invoice === null
    ? []
    : [
        invoice.outcome === "cancelled"
          ? `Invoice ${invoice.invoiceNumber} was cancelled with credit note ${invoice.correctiveDocumentNumber}.`
          : `Invoice ${invoice.invoiceNumber} was already cancelled with credit note ${invoice.correctiveDocumentNumber}.`,
        formatInvoiceNotices(invoice.notices),
        ...retryHint(invoice.invoiceId, invoice.notices),
      ];

/** What restoring the reservation does to its invoice, for the confirmation. */
export const planRestorationInvoiceConsequence = (
  restoration: AdministrationReservationDetailType["restoration"]
) =>
  restoration?.issuesNewInvoice === true
    ? [
        "Its invoice was cancelled with it, so a new invoice is issued and sent to the customer; the cancelled invoice and its credit note stay.",
      ]
    : [];

/** The new invoice a restore issued, for its output. */
export const formatRestorationInvoiceOutput = (
  invoice: AdministrationReservationRestorationResultType["invoice"]
) => {
  if (invoice === null) return [];
  const { invoiceNumber } = invoice;
  if (invoice.outcome === "issued") {
    return [`New invoice ${invoiceNumber} was issued and sent.`];
  }
  if (invoice.outcome === "not_issued") {
    return [
      "No new invoice was issued because the cancelled invoice could not be opened.",
    ];
  }
  const retry =
    invoice.outcome === "retrying"
      ? "Workspace retries it."
      : "The customer can request it from the invoice link, or restore again to retry.";
  return [
    invoiceNumber === null
      ? `The new invoice could not be issued; the restore stands. ${retry}`
      : `New invoice ${invoiceNumber} was issued but could not be sent. ${retry}`,
  ];
};

export const formatInvoiceArchiveOutput = (
  invoiceNumber: string,
  result: AdministrationInvoiceArchiveResultType
) =>
  result.changed
    ? `Archived invoice ${invoiceNumber}; it's hidden from the Admin UI and stays readable through dhw.`
    : `Invoice ${invoiceNumber} was already archived on ${result.archivedAt}.`;

export const formatInvoicePaymentPrompt = (
  invoice: Pick<
    AdministrationInvoiceListItemType,
    "invoiceNumber" | "currency" | "partialCredits" | "remainingAmount"
  >,
  paidOn: string
) => {
  const remainingNote =
    invoice.remainingAmount && (invoice.partialCredits?.length ?? 0) > 0
      ? ` Remaining balance after partial credit notes: ${invoice.remainingAmount} ${invoice.currency}.`
      : "";
  return `Mark invoice ${invoice.invoiceNumber} as paid on ${paidOn}?${remainingNote} The customer sees it as paid but isn't notified. This can't be undone.`;
};

export const formatInvoicePaymentOutput = (
  invoiceNumber: string,
  result: AdministrationInvoicePaymentResultType
) =>
  result.changed
    ? `Marked invoice ${invoiceNumber} as paid on ${result.paidOn}.`
    : `Invoice ${invoiceNumber} was already marked as paid on ${result.paidOn}.`;

export const formatInvoiceResendOutput = (
  result: AdministrationInvoiceRetryResultType
) => {
  if (result.notices === null)
    return result.changed
      ? `Retried delivery for invoice ${result.invoiceId}.`
      : `Invoice ${result.invoiceId} had no retryable delivery.`;
  return [
    result.changed
      ? `Retried the cancellation notices of invoice ${result.invoiceId}; the invoice email isn't sent again.`
      : `Invoice ${result.invoiceId} had no cancellation notice to retry.`,
    formatInvoiceNotices(result.notices),
  ].join("\n");
};
