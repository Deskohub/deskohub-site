import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import type { RecordedInvoicePayment } from "@deskohub/workspace-domain/features/accounting/invoice-payment";
import type { WorkspaceCoworkProductTier } from "@deskohub/workspace-domain/features/checkout/product-catalog";
import { getWorkspaceProductTierTitle } from "@deskohub/workspace-domain/features/checkout/product-catalog.i18n";
import { findWorkspaceCurrencyDefinition } from "@deskohub/workspace-domain/shared/money/currencies";
import {
  formatMoney,
  moneyToDecimalString,
} from "@deskohub/workspace-domain/shared/money/money";
import {
  formatInstantDate,
  formatPlainDate,
} from "@deskohub/workspace-domain/shared/utils/date-time-format";
import {
  type VatStatus,
  workspaceSiteConstants,
} from "@deskohub/workspace-domain/shared/utils/site-constants";
import { Match, Option } from "effect";
import {
  type EntryPackInvoiceDocument,
  type InvoiceDocument,
  isLineItemInvoiceDocument,
  type ManualInvoiceDocument,
  type ReservationInvoiceDocument,
} from "./invoice-document-schema";
import {
  formatInvoiceTotal,
  getInvoiceEffectiveTotal,
  getInvoiceSettlement,
  getInvoiceTotal,
  type InvoicePartialCreditAdjustment,
  type InvoiceTotal,
} from "./invoice-settlement";

export interface InvoicePresentationParty {
  readonly heading: string;
  readonly name: string;
  readonly details: readonly string[];
}

interface InvoicePresentationLine {
  readonly description: string;
  readonly amount: string;
  readonly kind: "discount" | "item";
}

interface InvoicePresentationFact {
  readonly label: string;
  readonly value: string;
}

export interface InvoicePresentationCreditSummary {
  readonly issuedTotalLabel: string;
  readonly issuedTotal: string;
  readonly credits: readonly {
    readonly label: string;
    readonly amount: string;
  }[];
}

export interface InvoicePresentation {
  readonly locale: Locale;
  readonly title: string;
  readonly invoiceNumber: string;
  readonly status: string;
  readonly factColumns: readonly [
    readonly [InvoicePresentationFact, InvoicePresentationFact | null],
    readonly [
      InvoicePresentationFact,
      InvoicePresentationFact | null,
      InvoicePresentationFact | null,
    ],
  ];
  readonly supplier: InvoicePresentationParty;
  readonly buyer: InvoicePresentationParty;
  readonly lineDescriptionHeading: string;
  readonly lineAmountHeading: string;
  readonly lines: readonly InvoicePresentationLine[];
  /** Present when partial credit notes reduce the issued invoice total. */
  readonly creditSummary?: InvoicePresentationCreditSummary;
  readonly totalLabel: string;
  readonly total: string;
  /** What the supplier's VAT status at issue says; none without wording. */
  readonly vatStatement: string | undefined;
  readonly footer: string;
}

type InvoiceCopy = {
  readonly title: string;
  readonly paid: string;
  readonly unpaid: string;
  readonly issued: string;
  readonly invoiceNumber: string;
  readonly issueDate: string;
  readonly paymentDate: string;
  readonly dueDate: string;
  readonly variableSymbol: string;
  readonly serviceDate: string;
  readonly reservationReference: string;
  readonly supplier: string;
  readonly buyer: string;
  readonly companyId: string;
  readonly vatId: string;
  readonly commercialRegister: string;
  readonly description: string;
  readonly amount: string;
  readonly total: string;
  readonly totalPaid: string;
  readonly totalDue: string;
  readonly creditNoteDeduction: (documentNumber: string) => string;
  readonly coworkProducts: Readonly<Record<WorkspaceCoworkProductTier, string>>;
  readonly coffee: string;
  readonly workstation: string;
  readonly meetingRoom: string;
  readonly office: string;
  readonly tableBase: string;
  readonly tableUsage: (minutes: number) => string;
  readonly discount: string;
  readonly hour: (count: number) => string;
  readonly day: (count: number) => string;
  readonly seat: (count: number) => string;
};

const getInvoiceCopy = (locale: Locale): InvoiceCopy => ({
  title: m.invoiceTitle({}, { locale }),
  paid: m.invoicePaidStatus({}, { locale }),
  unpaid: m.invoiceManualUnpaid({}, { locale }),
  issued: m.invoiceManualIssued({}, { locale }),
  invoiceNumber: m.invoiceNumberLabel({}, { locale }),
  issueDate: m.invoiceIssueDateLabel({}, { locale }),
  paymentDate: m.invoicePaymentDateLabel({}, { locale }),
  dueDate: m.invoiceManualDueDate({}, { locale }),
  variableSymbol: m.invoiceManualVariableSymbol({}, { locale }),
  serviceDate: m.invoiceServiceDateLabel({}, { locale }),
  reservationReference: m.invoiceReservationReferenceLabel({}, { locale }),
  supplier: m.invoiceSupplierLabel({}, { locale }),
  buyer: m.invoiceBuyerLabel({}, { locale }),
  companyId: m.invoiceCompanyIdLabel({}, { locale }),
  vatId: m.invoiceVatIdLabel({}, { locale }),
  commercialRegister: m.invoiceCommercialRegisterLabel({}, { locale }),
  description: m.invoiceDescriptionLabel({}, { locale }),
  amount: m.invoiceAmountLabel({}, { locale }),
  total: m.invoiceManualTotal({}, { locale }),
  totalPaid: m.invoiceTotalPaidLabel({}, { locale }),
  totalDue: m.invoiceManualTotalDue({}, { locale }),
  creditNoteDeduction: (documentNumber) =>
    m.invoicePartialCreditDeduction({ documentNumber }, { locale }),
  coworkProducts: {
    "open-space": getWorkspaceProductTierTitle("open-space", locale),
    "reserved-desk": getWorkspaceProductTierTitle("reserved-desk", locale),
    basic: getWorkspaceProductTierTitle("basic", locale),
    plus: getWorkspaceProductTierTitle("plus", locale),
    profi: getWorkspaceProductTierTitle("profi", locale),
  },
  coffee: m.invoiceCoffeeLineLabel({}, { locale }),
  workstation: m.invoiceWorkstationLineLabel({}, { locale }),
  meetingRoom: m.invoiceMeetingRoomLineLabel({}, { locale }),
  office: m.invoiceOfficeLineLabel({}, { locale }),
  tableBase: m.invoiceTableBaseLineLabel({}, { locale }),
  tableUsage: (minutes) =>
    m.invoiceTableUsageLineLabel({ minutes }, { locale }),
  discount: m.invoiceDiscountLabel({}, { locale }),
  hour: (count) => m.reservationMeetingRoomDurationHours({ count }, { locale }),
  day: (count) =>
    m.checkoutSummaryItemOfficeDayCount({ dayCount: count }, { locale }),
  seat: (count) => m.reservationOfficeSeatCountOption({ count }, { locale }),
});

export const getInvoicePresentation = (
  document: InvoiceDocument,
  recordedPayment: RecordedInvoicePayment | null,
  partialCredits: readonly InvoicePartialCreditAdjustment[] = []
): InvoicePresentation => {
  if (isLineItemInvoiceDocument(document)) {
    return getLineItemInvoicePresentation(
      document,
      recordedPayment,
      partialCredits
    );
  }

  const { locale } = document;
  const copy = getInvoiceCopy(locale);
  const settlement = getSettlementPresentation(
    document,
    recordedPayment,
    copy,
    partialCredits
  );
  const issuedTotal = formatMoney(document.quote.payment.expectedPrice, locale);
  const effectiveTotal = getInvoiceEffectiveTotal(document, partialCredits);
  const creditSummary: InvoicePresentationCreditSummary | undefined =
    partialCredits.length > 0
      ? {
          issuedTotalLabel: copy.total,
          issuedTotal,
          credits: partialCredits.map((credit) => ({
            label: copy.creditNoteDeduction(credit.documentNumber),
            amount: `−${formatInvoiceTotal(
              { amount: credit.creditedAmount, currency: credit.currency },
              locale
            )}`,
          })),
        }
      : undefined;

  return {
    locale,
    title: copy.title,
    invoiceNumber: document.invoiceNumber,
    status: settlement.status,
    factColumns: [
      [
        { label: copy.invoiceNumber, value: document.invoiceNumber },
        {
          label: copy.reservationReference,
          value: document.workspaceReservationId,
        },
      ],
      [
        {
          label: copy.issueDate,
          value: formatDocumentInstant(document.issuedAt, locale),
        },
        document.fulfilledAt
          ? {
              label: copy.serviceDate,
              value: formatDocumentInstant(document.fulfilledAt, locale),
            }
          : null,
        document.paidAt
          ? {
              label: copy.paymentDate,
              value: formatDocumentInstant(document.paidAt, locale),
            }
          : null,
      ],
    ],
    supplier: getSupplierPresentation(document, copy),
    buyer: getBuyerPresentation(document, copy),
    lineDescriptionHeading: copy.description,
    lineAmountHeading: copy.amount,
    lines: [
      ...getItemLines(document, copy),
      ...document.quote.payment.discounts.map(
        ({ amount, discount }): InvoicePresentationLine => ({
          kind: "discount",
          description: getDiscountDescription(copy, discount.label),
          amount: `−${formatMoney(amount, locale)}`,
        })
      ),
    ],
    ...(creditSummary && { creditSummary }),
    totalLabel: settlement.totalLabel,
    total:
      partialCredits.length > 0
        ? formatInvoiceTotal(effectiveTotal, locale)
        : issuedTotal,
    vatStatement: getVatStatement(document),
    footer: `${document.supplier.legalName} · ${document.supplier.contactEmail}`,
  };
};

const getLineItemInvoicePresentation = (
  document: ManualInvoiceDocument | EntryPackInvoiceDocument,
  recordedPayment: RecordedInvoicePayment | null,
  partialCredits: readonly InvoicePartialCreditAdjustment[] = []
): InvoicePresentation => {
  const copy = getInvoiceCopy(document.locale);
  const settlement = getSettlementPresentation(
    document,
    recordedPayment,
    copy,
    partialCredits
  );
  const issuedTotal = formatDecimalAmount(getInvoiceTotal(document));
  const effectiveTotal = getInvoiceEffectiveTotal(document, partialCredits);
  const creditSummary: InvoicePresentationCreditSummary | undefined =
    partialCredits.length > 0
      ? {
          issuedTotalLabel: copy.total,
          issuedTotal,
          credits: partialCredits.map((credit) => ({
            label: copy.creditNoteDeduction(credit.documentNumber),
            amount: `−${formatDecimalAmount({
              amount: credit.creditedAmount,
              currency: credit.currency,
            })}`,
          })),
        }
      : undefined;

  return {
    locale: document.locale,
    title: copy.title,
    invoiceNumber: document.invoiceNumber,
    factColumns: [
      [
        { label: copy.invoiceNumber, value: document.invoiceNumber },
        settlement.variableSymbolFact,
      ],
      [
        {
          label: copy.issueDate,
          value: formatDocumentInstant(document.issuedAt, document.locale),
        },
        {
          label: copy.serviceDate,
          value: formatInvoicePlainDate(document.serviceDate, document.locale),
        },
        settlement.dateFact,
      ],
    ],
    supplier: getSupplierPresentation(document, copy),
    buyer: getBuyerPresentation(document, copy),
    lineDescriptionHeading: copy.description,
    lineAmountHeading: copy.amount,
    lines: document.lines.map((line) => ({
      kind: "item" as const,
      description: line.description,
      amount: formatDecimalAmount({
        amount: line.price,
        currency: document.currency,
      }),
    })),
    ...(creditSummary && { creditSummary }),
    status: settlement.status,
    totalLabel: settlement.totalLabel,
    total: formatDecimalAmount(effectiveTotal),
    vatStatement: getVatStatement(document),
    footer: `${document.supplier.legalName} · ${document.supplier.contactEmail}`,
  };
};

const vatStatements: Readonly<
  Record<VatStatus, ((locale: Locale) => string) | undefined>
> = {
  "not-vat-payer": (locale) => m.invoiceNonVatPayerStatement({}, { locale }),
  // No invoice wording exists for a VAT payer yet.
  "vat-payer": undefined,
};

/**
 * The statement of the VAT status a document was issued under, not the
 * current setting: an issued document never changes.
 */
export const getSupplierVatStatement = (
  supplier: Pick<InvoiceDocument["supplier"], "vatStatus">,
  locale: Locale
) => vatStatements[supplier.vatStatus]?.(locale);

const getVatStatement = (document: InvoiceDocument) =>
  getSupplierVatStatement(document.supplier, document.locale);

/** The status, total label, and payment facts an invoice's settlement prints. */
const getSettlementPresentation = (
  document: InvoiceDocument,
  recordedPayment: RecordedInvoicePayment | null,
  copy: InvoiceCopy,
  partialCredits: readonly InvoicePartialCreditAdjustment[] = []
): {
  readonly status: string;
  readonly totalLabel: string;
  readonly dateFact: InvoicePresentationFact | null;
  readonly variableSymbolFact: InvoicePresentationFact | null;
} => {
  const { locale } = document;
  const variableSymbolFact = (variableSymbol: string | null) =>
    variableSymbol
      ? { label: copy.variableSymbol, value: variableSymbol }
      : null;

  return Match.value(
    getInvoiceSettlement(document, recordedPayment, partialCredits)
  ).pipe(
    Match.tagsExhaustive({
      Paid: ({ paidOn, variableSymbol }) => ({
        status: copy.paid,
        totalLabel: copy.totalPaid,
        dateFact: paidOn
          ? {
              label: copy.paymentDate,
              value: formatInvoicePlainDate(paidOn, locale),
            }
          : null,
        variableSymbolFact: variableSymbolFact(variableSymbol),
      }),
      PaymentRequested: ({ dueDate, variableSymbol }) => ({
        status: copy.unpaid,
        totalLabel: copy.totalDue,
        dateFact: {
          label: copy.dueDate,
          value: formatInvoicePlainDate(dueDate, locale),
        },
        variableSymbolFact: variableSymbolFact(variableSymbol),
      }),
      NothingDue: () => ({
        status: copy.issued,
        totalLabel: copy.total,
        dateFact: null,
        variableSymbolFact: null,
      }),
    })
  );
};

/** The issued parties an accounting document prints, in its own locale. */
type AccountingDocumentParties = Pick<
  InvoiceDocument,
  "buyer" | "locale" | "supplier"
>;

/**
 * The supplier and buyer blocks of an accounting document, from its stored
 * parties; an invoice and its corrective document print the same blocks.
 */
export const getAccountingDocumentPartiesPresentation = (
  document: AccountingDocumentParties
): {
  readonly supplier: InvoicePresentationParty;
  readonly buyer: InvoicePresentationParty;
} => {
  const copy = getInvoiceCopy(document.locale);
  return {
    supplier: getSupplierPresentation(document, copy),
    buyer: getBuyerPresentation(document, copy),
  };
};

const getBuyerPresentation = (
  document: AccountingDocumentParties,
  copy: InvoiceCopy
): InvoicePresentationParty => {
  const { buyer, locale } = document;
  const address = buyer.address;
  const details = [
    address.line1,
    address.line2,
    `${address.postalCode} ${address.city}`,
    formatCountry(address.country, locale),
  ].filter((line): line is string => Boolean(line));

  if (buyer.kind === "business") {
    details.push(`${copy.companyId}: ${buyer.companyId}`);
    if (buyer.vatId) details.push(`${copy.vatId}: ${buyer.vatId}`);
  }

  return {
    heading: copy.buyer,
    name: buyer.legalName,
    details,
  };
};

const getSupplierPresentation = (
  document: AccountingDocumentParties,
  copy: InvoiceCopy
): InvoicePresentationParty => ({
  heading: copy.supplier,
  name: document.supplier.legalName,
  details: [
    document.supplier.address.street,
    document.supplier.address.cityDistrict,
    `${document.supplier.address.postalCode} ${document.supplier.address.city}`,
    formatCountry(document.supplier.address.country, document.locale),
    `${copy.companyId}: ${document.supplier.companyId}`,
    ...(document.supplier.commercialRegister
      ? [
          `${copy.commercialRegister}: ${document.supplier.commercialRegister.section} ${document.supplier.commercialRegister.file}, ${document.supplier.commercialRegister.court}`,
        ]
      : []),
    document.supplier.contactEmail,
  ],
});

/**
 * Each line an invoice states, in order: its description in the document
 * locale and its exact signed amount as decimal text. A discount line is
 * negative.
 */
export const getInvoiceStatedLines = (
  document: InvoiceDocument
): readonly { readonly description: string; readonly amount: string }[] => {
  if (isLineItemInvoiceDocument(document)) {
    return document.lines.map(({ description, price }) => ({
      description,
      amount: price,
    }));
  }

  const copy = getInvoiceCopy(document.locale);
  return [
    ...getStatedQuoteItems(document).map((item) => ({
      description: getItemLine(document, copy, item).description,
      amount: moneyToDecimalString(item.amount),
    })),
    ...document.quote.payment.discounts.map(({ amount, discount }) => ({
      description: getDiscountDescription(copy, discount.label),
      amount: moneyToDecimalString({ ...amount, value: -amount.value }),
    })),
  ];
};

const getDiscountDescription = (copy: InvoiceCopy, label: string) =>
  `${copy.discount}: ${label}`;

const getItemLines = (
  document: ReservationInvoiceDocument,
  copy: InvoiceCopy
): readonly InvoicePresentationLine[] =>
  getStatedQuoteItems(document).map((item) =>
    getItemLine(document, copy, item)
  );

const getStatedQuoteItems = (document: ReservationInvoiceDocument) =>
  document.quote.items.filter(
    (item) => item.type !== "table-usage" || item.amount.value !== 0
  );

const getItemLine = (
  document: ReservationInvoiceDocument,
  copy: InvoiceCopy,
  item: ReservationInvoiceDocument["quote"]["items"][number]
): InvoicePresentationLine =>
  Match.value(item).pipe(
    Match.discriminatorsExhaustive("type")({
      cowork: ({ amount, tier }) => ({
        kind: "item" as const,
        description: copy.coworkProducts[tier],
        amount: formatMoney(amount, document.locale),
      }),
      coffee: ({ amount }) => ({
        kind: "item" as const,
        description: copy.coffee,
        amount: formatMoney(amount, document.locale),
      }),
      workstation: ({ amount }) => ({
        kind: "item" as const,
        description: copy.workstation,
        amount: formatMoney(amount, document.locale),
      }),
      "meeting-room": ({ amount, duration }) => {
        const durationLabel =
          duration.unit === "day"
            ? copy.day(duration.amount)
            : copy.hour(duration.amount);
        return {
          kind: "item" as const,
          description: `${copy.meetingRoom} · ${durationLabel}`,
          amount: formatMoney(amount, document.locale),
        };
      },
      "table-base": ({ amount, seats }) => ({
        kind: "item" as const,
        description: `${copy.tableBase} · ${copy.seat(seats)}`,
        amount: formatMoney(amount, document.locale),
      }),
      "table-usage": ({ amount, durationMinutes }) => ({
        kind: "item" as const,
        description: copy.tableUsage(durationMinutes),
        amount: formatMoney(amount, document.locale),
      }),
      office: ({ amount, dayCount, seats }) => ({
        kind: "item" as const,
        description: `${copy.office} · ${copy.day(dayCount)} · ${copy.seat(seats)}`,
        amount: formatMoney(amount, document.locale),
      }),
    })
  );

/** An issued instant as its Prague calendar date in the document locale. */
export const formatDocumentInstant = (value: string, locale: Locale) =>
  formatInstantDate({
    instant: Temporal.Instant.from(value),
    locale,
    timeZone: workspaceSiteConstants.location.timeZone,
  });

const displayRegionName = Option.liftThrowable(
  (country: string, locale: Locale) =>
    new Intl.DisplayNames([locale], { type: "region" }).of(country)
);

/** The localized region name, or the stored code when Intl has no name. */
const formatCountry = (country: string, locale: Locale) =>
  displayRegionName(country, locale).pipe(
    Option.flatMap(Option.fromNullishOr),
    Option.getOrElse(() => country)
  );

const formatInvoicePlainDate = (value: string, locale: Locale) =>
  formatPlainDate({ date: Temporal.PlainDate.from(value), locale });

/**
 * Exact decimal amounts print as plain decimal text and the code, such as
 * "1234.50 CZK"; manual invoices and corrective documents state them so.
 */
export const formatDecimalAmount = ({ amount, currency }: InvoiceTotal) => {
  const exponent = findWorkspaceCurrencyDefinition(currency)?.exponent ?? 0;
  const [integer, fraction = ""] = amount.split(".");
  return `${integer}${exponent > 0 ? `.${fraction.padEnd(exponent, "0")}` : ""} ${currency}`;
};
