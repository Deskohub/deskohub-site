import "@/shared/polyfills/temporal";

import {
  DotyposCustomerIdSchema,
  DotyposReservationIdSchema,
} from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { normalizedCoworkReservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/cowork-reservation.i18n";
import { normalizedMeetingRoomReservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/meeting-room-reservation.i18n";
import { normalizedOfficeReservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/office-reservation.i18n";
import { Effect, Schema } from "effect";
import type { PreparedCustomerQuote } from "@/features/checkout/backend/checkout/checkout-pricing.service";
import {
  buildCoworkReservationQuote,
  type CoworkReservationQuoteOrder,
} from "@/features/checkout/checkout-quote.test-utils";
import { getReservationQuoteFingerprint } from "@/features/checkout/reservation-quote-fingerprint";
import { getMeetingRoomReservationQuote } from "@/features/checkout/reservation-quote-meeting-room";
import { buildOfficeReservationQuote } from "@/features/checkout/reservation-quote-office";
import type { Locale } from "@/features/i18n";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import {
  instantStringSchema,
  plainDateStringSchema,
} from "@/shared/utils/temporal";
import {
  companyRegistrationIdSchema,
  makeAccountingDocumentSnapshot,
  vatRegistrationIdSchema,
} from "./accounting-document-snapshot";
import {
  formatInvoiceNumber,
  type InvoiceBuyer,
  type InvoiceDocument,
  isLineItemInvoiceDocument,
  type ManualInvoiceDocument,
  makeInvoiceDocument,
  makeManualInvoiceDocument,
  type ReservationInvoiceDocument,
} from "./invoice";
import {
  type ManualInvoicePayment,
  manualInvoiceInputSchema,
  normalizeManualInvoiceInput,
} from "./manual-invoice";

const syntheticEmail = testEmailAddress("synthetic");

const issuedAt = Temporal.Instant.from("2026-08-12T12:34:56.789Z");
const paidAt = Temporal.Instant.from("2026-08-10T12:30:00Z");
const fulfilledAt = Temporal.Instant.from("2026-08-11T08:00:00Z");

const businessBuyer = {
  kind: "business" as const,
  legalName: "Žluťoučký kůň s.r.o.",
  companyId: companyRegistrationIdSchema.make("12345678"),
  vatId: vatRegistrationIdSchema.make("CZ12345678"),
  address: {
    line1: "Příčná 12",
    line2: "Dům číslo 3",
    city: "Praha",
    postalCode: "110 00",
    country: "CZ",
  },
} satisfies InvoiceBuyer;

const personalAddress = {
  line1: "Synthetic 1",
  city: "Praha",
  postalCode: "100 00",
  country: "CZ",
};

export const makeCoworkInvoiceDocument = (
  locale: Locale,
  options: { readonly businessBuyer?: boolean } = {}
): ReservationInvoiceDocument => {
  const order = {
    entryTier: "open-space",
    coffee: true,
  } satisfies CoworkReservationQuoteOrder;
  const prepared: PreparedCustomerQuote = {
    kind: "cowork",
    reservation: Schema.decodeUnknownSync(
      normalizedCoworkReservationOrderSchema
    )({
      kind: "cowork",
      ...order,
      date: "2099-01-01",
      name: "Ada Lovelace",
      email: syntheticEmail,
      phone: "+420 700 000 000",
      billing: options.businessBuyer
        ? { purpose: "business", invoice: "required", buyer: businessBuyer }
        : {
            purpose: "personal",
            invoice: "requested",
            address: personalAddress,
          },
    }),
    quote: buildCoworkReservationQuote(order),
  };

  return issueTestInvoice({
    locale,
    prepared,
    sequence: 1,
    buyer: options.businessBuyer ? businessBuyer : undefined,
  });
};

export const makeMeetingRoomInvoiceDocument = (
  locale: Locale
): InvoiceDocument => {
  const reservation = normalizedMeetingRoomReservationOrderSchema.make({
    kind: "meeting-room",
    duration: { unit: "hour", amount: 4 },
    reservationDate: plainDateStringSchema.make("2099-02-03"),
    startsAt: instantStringSchema.make("2099-02-03T08:00:00Z"),
    endsAt: instantStringSchema.make("2099-02-03T12:00:00Z"),
    name: "Grace Hopper",
    email: syntheticEmail,
    phone: "+420 700 000 000",
    billing: {
      purpose: "personal",
      invoice: "requested",
      address: personalAddress,
    },
  });
  const quoteWithoutFingerprint = Effect.runSync(
    getMeetingRoomReservationQuote(reservation)
  );
  const prepared: PreparedCustomerQuote = {
    kind: "meeting-room",
    reservation,
    quote: {
      ...quoteWithoutFingerprint,
      fingerprint: getReservationQuoteFingerprint(
        reservation,
        quoteWithoutFingerprint
      ),
    },
  };

  return issueTestInvoice({ locale, prepared, sequence: 2 });
};

export const makeOfficeInvoiceDocument = (locale: Locale): InvoiceDocument => {
  const reservation = normalizedOfficeReservationOrderSchema.make({
    kind: "office",
    startsOn: plainDateStringSchema.make("2099-06-20"),
    endsOn: plainDateStringSchema.make("2099-06-21"),
    seats: 3,
    name: "Katherine Johnson",
    email: syntheticEmail,
    phone: "+420 700 000 000",
    billing: {
      purpose: "personal",
      invoice: "requested",
      address: personalAddress,
    },
  });
  const prepared: PreparedCustomerQuote = {
    kind: "office",
    reservation,
    quote: Effect.runSync(buildOfficeReservationQuote(reservation)),
  };

  return issueTestInvoice({ locale, prepared, sequence: 3 });
};

export const makeTestManualInvoiceDocument = (
  locale: Locale,
  price = "450",
  payment: ManualInvoicePayment = {
    status: "due",
    date: plainDateStringSchema.make("2026-09-01"),
  }
): ManualInvoiceDocument => {
  const input = Schema.decodeUnknownSync(manualInvoiceInputSchema)({
    invoiceId: "018f47d2-8f7c-7c5e-9f9a-6ef21f90cb23",
    dotyposCustomerId: "dotypos-customer-manual",
    buyer: {
      kind: "person",
      legalName: "Ada Lovelace",
      address: personalAddress,
    },
    deliveryEmail: testEmailAddress("manual-invoice"),
    locale,
    serviceDate: "2026-08-18",
    payment,
    currency: "CZK",
    lines: [{ description: "One-off space rental", price }],
    provenance: { source: "admin-ui", actor: "synthetic-admin" },
  });
  return makeManualInvoiceDocument({
    normalized: Effect.runSync(normalizeManualInvoiceInput(input)),
    invoiceNumber: formatInvoiceNumber({ year: 2026, sequence: 42 }),
    issuedAt,
  });
};

const issueTestInvoice = (input: {
  readonly locale: Locale;
  readonly prepared: PreparedCustomerQuote;
  readonly sequence: number;
  readonly buyer?: InvoiceBuyer;
}): ReservationInvoiceDocument => {
  const source = makeAccountingDocumentSnapshot({
    workspaceReservationId: workspaceReservationIdSchema.make(
      `reservation-${input.sequence}`
    ),
    dotyposReservationId: DotyposReservationIdSchema.make(
      `dotypos-reservation-${input.sequence}`
    ),
    dotyposCustomerId: DotyposCustomerIdSchema.make(
      `dotypos-customer-${input.sequence}`
    ),
    locale: input.locale,
    prepared: input.prepared,
  });
  const buyer =
    input.buyer ??
    ({
      kind: "person",
      legalName: input.prepared.reservation.name,
      address: personalAddress,
    } satisfies InvoiceBuyer);

  const document = makeInvoiceDocument({
    source,
    buyer,
    paymentAttemptId: `payment-attempt-${input.sequence}`,
    invoiceNumber: formatInvoiceNumber({
      year: 2026,
      sequence: input.sequence,
    }),
    issuedAt,
    fulfilledAt,
    paidAt,
  });
  if (isLineItemInvoiceDocument(document)) {
    throw new Error("Expected a reservation invoice document");
  }
  return document;
};
