import "@/shared/testing/workspace-test-env";
import { describe, expect, test } from "bun:test";
import {
  mapSupportedLocales,
  supportedLocales,
} from "@deskohub/i18n/locale-registry";
import {
  EmailDocument,
  EmailValueSnapshot,
  selectedEmailCustomerShape as selectedEmailCustomerFields,
} from "@deskohub/workspace-admin-api";
import {
  CustomerActivityReads,
  deliveryCustomerValueSource,
} from "@deskohub/workspace-backend/features/emails/values/customer/customer-value-source.service";
import { customerActivityIn } from "@deskohub/workspace-backend/features/emails/values/customer/localized-customer-details";
import { customerValueSnapshot } from "@deskohub/workspace-backend/features/emails/values/preparation/email-value-generation";
import {
  getAdministrationPaymentAttemptStateLabel,
  getAdministrationPaymentProviderLabel,
  getAdministrationPaymentStateLabel,
} from "@deskohub/workspace-domain/features/administration/payment-presentation";
import { getAdministrationReservationStatusLabel } from "@deskohub/workspace-domain/features/administration/reservation-presentation";
import { getAdministrationReservationProductTitle } from "@deskohub/workspace-domain/features/administration/reservation-product";
import {
  reservationRestorationNoteLabels,
  reservationStatusNoteLabels,
} from "@deskohub/workspace-domain/features/administration/reservation-status-labels";
import { getClaimReleaseReasonLabel } from "@deskohub/workspace-domain/features/discounts/admin/claim-release-reason";
import { discountLabelFor } from "@deskohub/workspace-domain/features/discounts/discount-label";
import { Effect, Layer, Result, Schema, Struct } from "effect";
import { render, toPlainText } from "react-email";
import type { AdministrationCustomerActivity } from "@/features/administration/administration.service";
import { m as administrationMessages } from "@/features/administration/i18n";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import {
  adminCodeClaim,
  adminCustomer,
  adminCustomerCode,
  adminCustomerProfile,
  adminCustomerVoucher,
  adminVoucherClaim,
} from "@/features/discounts/admin/customer-admin-fixtures.test-utils";
import { DiscountAdministration } from "@/features/discounts/admin/discount-administration.service";
import { renderEmailContent } from "@/features/emails/body/email-content";
import { type Locale, m } from "@/features/i18n";
import { dotyposCustomerIdSchema } from "@/features/reservation/dotypos-customer";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import { CustomerValues } from "./customer-values.service";

const customerId = Schema.decodeUnknownSync(dotyposCustomerIdSchema)(
  "synthetic-customer"
);
const product = { kind: "cowork", tier: "open-space" } as const;

/** 250.50 Kč in minor units, as every stored amount is. */
const money = { value: 25_050, exponent: 2, currency: "CZK" } as const;

const payment = {
  id: paymentAttemptIdSchema.make("019c0000-0000-7000-8000-0000000000aa"),
  state: "failed",
  refundState: "required",
  providerOrderId: null,
  provider: "nexi",
  providerLabel: "Online payment",
  stateLabel: "Unsuccessful",
  failureCode: null,
  amount: money,
  refundTarget: null,
  refundedAmount: money,
  refundedAt: null,
  createdAt: "2026-12-21T09:00:00Z",
  providerOrderCreatedAt: null,
  updatedAt: "2026-12-21T09:00:00Z",
} as const;

const reservation = (
  id: string,
  startsAt: string,
  date: string
): AdministrationCustomerActivity["reservations"][number] => ({
  id: workspaceReservationIdSchema.make(id),
  dotyposReservationId: null,
  customerId,
  customer: null,
  liveDetailsAvailable: true,
  startsAt,
  endsAt: null,
  setupStartsAt: null,
  date,
  type: "cowork",
  product,
  typeLabel: getAdministrationReservationProductTitle(product, "en-US"),
  purpose: "business",
  status: { group: "complete", code: "complete", label: "Complete" },
  withdrawal: {
    refundAmount: money,
    refundAmountDue: money,
    settlement: "in_progress",
  },
  statusNote: "Cancelled in Dotypos",
  statusNoteCode: "cancelled_in_dotypos",
  createdAt: "2026-12-20T09:00:00Z",
  latestPayment: payment,
  updatedAt: "2026-12-20T09:00:00Z",
});

const activity: AdministrationCustomerActivity = {
  // September sorts after December as Czech text, and before it as a date.
  reservations: [
    reservation(
      "019c0000-0000-7000-8000-000000000001",
      "2026-12-22T19:18:45.265318Z",
      "2026-12-22"
    ),
    reservation(
      "019c0000-0000-7000-8000-000000000002",
      "2026-09-03T06:00:00Z",
      "2026-09-03"
    ),
  ],
  transactions: [
    {
      attempt: payment,
      reservation: {
        id: workspaceReservationIdSchema.make(
          "019c0000-0000-7000-8000-000000000001"
        ),
        product,
        typeLabel: "Open Space",
      },
    },
  ],
  reservationHistoryTruncated: false,
  transactionHistoryTruncated: false,
  marketingConsent: null,
  stats: {
    reservationCount: 2,
    favoriteProduct: getAdministrationReservationProductTitle(product, "en-US"),
    favoriteReservationProduct: product,
    revenue: [money],
    discountSavings: [money],
  },
};

const profile = adminCustomerProfile({
  customer: adminCustomer({ id: customerId, displayName: "Synthetic" }),
  codes: [
    adminCustomerCode({
      serviceDateFrom: plainDateStringSchema.make("2026-10-05"),
    }),
  ],
  claims: [
    adminCodeClaim({
      state: "released",
      releaseReason: "nexi_payment_failed",
      appliedAmount: money,
    }),
  ],
  voucherClaims: [
    adminVoucherClaim({
      state: "released",
      releaseReason: "synthetic_reason",
      appliedAmount: money,
    }),
  ],
  vouchers: [
    adminCustomerVoucher({ issuedCredit: money, remainingCredit: money }),
  ],
});

const customers = CustomerValues.Delivery.pipe(
  Layer.provide(deliveryCustomerValueSource),
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(DiscountAdministration, {
        loadCustomerProfile: () => Effect.succeed(profile),
      }),
      Layer.mock(CustomerActivityReads, {
        loadCustomerActivityStrict: () => Effect.succeed(activity),
      })
    )
  )
);

const reservationFields = [
  ["typeLabel"],
  ["type"],
  ["startsAt"],
  ["date"],
  ["status", "label"],
  ["status", "group"],
  ["statusNote"],
  ["purpose"],
  ["latestPayment", "state"],
  ["latestPayment", "refundState"],
  ["latestPayment", "stateLabel"],
  ["latestPayment", "providerLabel"],
] as const;
const codeFields = [
  ["discountLabel"],
  ["validFrom"],
  ["serviceDateFrom"],
] as const;
const claimFields = [["state"], ["releaseReason"]] as const;

const source = {
  favorite: {
    kind: "customer",
    path: ["activity", "stats", "favoriteProduct"],
  },
  visits: {
    kind: "customer",
    path: ["activity", "reservations"],
    fields: reservationFields,
  },
  codes: {
    kind: "customer",
    path: ["profile", "codes"],
    fields: codeFields,
  },
  claims: {
    kind: "customer",
    path: ["profile", "claims"],
    fields: claimFields,
  },
  voucher_claims: {
    kind: "customer",
    path: ["profile", "voucherClaims"],
    fields: claimFields,
  },
} as const;

const componentFields = (fields: readonly (readonly string[])[]) =>
  fields.map((field) => ({ field, labelKey: "label" }));

const texts = {
  subject: [{ _tag: "Value", name: "favorite" }],
  preheader: [],
  texts: { label: [{ _tag: "Text", text: "-" }] },
};

/** An email published before this version: its frozen shapes know no formats. */
const document = Schema.decodeUnknownSync(EmailDocument)({
  purpose: "marketing",
  templateKey: "workspace",
  structure: [
    {
      _tag: "List",
      id: "visits",
      value: "visits",
      fields: componentFields(reservationFields),
      sort: { path: ["startsAt"], direction: "asc" },
    },
    {
      _tag: "List",
      id: "codes",
      value: "codes",
      fields: componentFields(codeFields),
    },
    {
      _tag: "List",
      id: "claims",
      value: "claims",
      fields: componentFields(claimFields),
    },
    {
      _tag: "List",
      id: "voucher-claims",
      value: "voucher_claims",
      fields: componentFields(claimFields),
    },
  ],
  translations: mapSupportedLocales(() => texts),
  values: Object.entries(source).map(([name, selection]) => ({
    name,
    source: selection,
    customerShape: selectedEmailCustomerFields(selection),
  })),
});

/** Every amount of money an email can show. */
const amounts = [
  [
    ["activity", "reservations"],
    ["withdrawal", "refundAmount"],
  ],
  [
    ["activity", "reservations"],
    ["latestPayment", "amount"],
  ],
  [
    ["activity", "reservations"],
    ["latestPayment", "refundedAmount"],
  ],
  [
    ["activity", "transactions"],
    ["attempt", "amount"],
  ],
  [
    ["activity", "transactions"],
    ["attempt", "refundedAmount"],
  ],
  [["activity", "stats", "revenue"], []],
  [["activity", "stats", "discountSavings"], []],
  [["profile", "claims"], ["appliedAmount"]],
  [["profile", "voucherClaims"], ["appliedAmount"]],
  [["profile", "vouchers"], ["issuedCredit"]],
  [["profile", "vouchers"], ["remainingCredit"]],
].map(([path = [], field = []], index) => {
  const fields = [
    [...field, "value"],
    [...field, "currency"],
  ];
  const selection = { kind: "customer", path, fields, limit: 1 } as const;
  return { name: `amount_${index}`, field, fields, selection };
});

const amountsDocument = Schema.decodeUnknownSync(EmailDocument)({
  purpose: "marketing",
  templateKey: "workspace",
  structure: amounts.map(({ name, fields }) => ({
    _tag: "List",
    id: name,
    value: name,
    fields: componentFields(fields),
  })),
  translations: mapSupportedLocales(() => ({
    ...texts,
    subject: [{ _tag: "Text", text: "-" }],
  })),
  values: amounts.map(({ name, selection }) => ({
    name,
    source: selection,
    customerShape: selectedEmailCustomerFields(selection),
  })),
});

/** An amount as it was stored before, in minor units, under its `field`. */
const amountInMinorUnits = (field: readonly string[]) =>
  field.reduceRight<Schema.Json>((inner, name) => ({ [name]: inner }), {
    value: 25_050,
    currency: "CZK",
  });

/** Snapshots as delivery stores them and reads them back. */
const storedValues = (locale: Locale, email = document) =>
  Effect.forEach(email.values, (definition) => {
    if (definition.source.kind !== "customer")
      return Effect.die("Every value here reads the customer");
    return customerValueSnapshot({
      customerId,
      definition: { ...definition, source: definition.source },
      locale,
    }).pipe(
      Effect.flatMap(
        Schema.encodeEffect(Schema.fromJsonString(EmailValueSnapshot))
      ),
      Effect.flatMap(
        Schema.decodeEffect(Schema.fromJsonString(EmailValueSnapshot))
      ),
      Effect.map((snapshot) => [definition.name, snapshot] as const)
    );
  }).pipe(
    Effect.map(
      (entries): Record<string, EmailValueSnapshot> =>
        Object.fromEntries(entries)
    ),
    Effect.provide(customers),
    Effect.runPromise
  );

const renderedLines = async (
  locale: Locale,
  values: Record<string, EmailValueSnapshot>,
  email = document
) => {
  const content = Result.getOrThrow(
    renderEmailContent({ document: email, locale, values })
  );
  const html = await render(content.body);
  return { subject: content.subject, text: toPlainText(html) };
};

const day = (locale: Locale, date: string) =>
  new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeZone: "UTC",
  }).format(new Date(`${date}T12:00:00Z`));

const time = (locale: Locale, instant: string) =>
  new Intl.DateTimeFormat(locale, { timeStyle: "short", timeZone: "UTC" })
    .format(new Date(instant))
    .replace(/\s/g, " ");

const aReservation = reservation(
  "019c0000-0000-7000-8000-000000000001",
  "2026-12-22T19:18:45Z",
  "2026-12-22"
);

/** The label or note of `reservation` as the customer's email shows it. */
const reservationIn = (
  locale: Locale,
  changes: Partial<AdministrationCustomerActivity["reservations"][number]>
) =>
  customerActivityIn(
    { ...activity, reservations: [{ ...aReservation, ...changes }] },
    locale
  ).reservations[0];

/** The statuses that stand for work staff must do, in the customer's words. */
const statusesIn = (locale: Locale) =>
  Object.fromEntries(
    (
      [
        "recovering_payment",
        "recovery_review",
        "confirmation_issue",
        "refund_required",
        "cancellation_issue",
        "abandoned",
        "withdrawn",
      ] as const
    ).map((code) => [
      code,
      reservationIn(locale, {
        status: { group: "attention", code, label: "" },
      })?.status.label,
    ])
  );

const statusNotesIn = (locale: Locale) => ({
  ...Object.fromEntries(
    Struct.keys(reservationStatusNoteLabels).map((code) => [
      code,
      reservationIn(locale, { statusNoteCode: code, statusNote: "" })
        ?.statusNote,
    ])
  ),
  ...Object.fromEntries(
    Struct.keys(reservationRestorationNoteLabels).map((code) => [
      code,
      reservationIn(locale, { restorationNoteCode: code, statusNote: "" })
        ?.statusNote,
    ])
  ),
});

describe("customer values in the recipient's language", () => {
  test.each(supportedLocales)(
    "names products, statuses and dates in %s",
    async (locale) => {
      const { subject, text } = await renderedLines(
        locale,
        await storedValues(locale)
      );
      const title = getAdministrationReservationProductTitle(product, locale);

      expect(subject).toBe(title);
      for (const shown of [
        title,
        administrationMessages.administrationFilterReservationTypeCowork(
          {},
          { locale }
        ),
        day(locale, "2026-12-22"),
        day(locale, "2026-09-03"),
        // The Workspace's clock, an hour ahead of the stored 19:18 UTC.
        time(locale, "2026-12-22T20:18:00Z"),
        getAdministrationReservationStatusLabel("complete", locale),
        getAdministrationReservationStatusLabel("cancelled", locale),
        administrationMessages.administrationFilterReservationStatusComplete(
          {},
          { locale }
        ),
        m.reservationPurposeBusinessLabel({}, { locale }),
        m.emailRefundPending({}, { locale }),
        getClaimReleaseReasonLabel("nexi_payment_failed", locale),
        getClaimReleaseReasonLabel("synthetic_reason", locale),
        getAdministrationPaymentAttemptStateLabel("failed", locale),
        getAdministrationPaymentStateLabel(payment, locale),
        getAdministrationPaymentProviderLabel("nexi", locale),
        discountLabelFor(
          { "cs-CZ": "Letní sleva", "en-US": "Summer discount" },
          locale
        ),
        day(locale, "2026-08-01"),
        day(locale, "2026-10-05"),
      ])
        expect(text).toContain(shown);
      expect(text).not.toContain("Dotypos");
      expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}/);
      expect(text).not.toMatch(
        /^-(cowork|complete|failed|business|required|released|nexi_payment_failed|synthetic_reason)$/m
      );
    }
  );

  test.each(supportedLocales)(
    "tells a customer nothing worded as work for staff in %s",
    (locale) => {
      const beingConfirmed = m.emailReservationBeingConfirmed({}, { locale });
      const beingChecked = m.emailReservationBeingChecked({}, { locale });
      const refundPending = m.emailRefundPending({}, { locale });

      expect(statusesIn(locale)).toEqual({
        recovering_payment: beingConfirmed,
        recovery_review: beingChecked,
        confirmation_issue: beingChecked,
        refund_required: refundPending,
        cancellation_issue: getAdministrationReservationStatusLabel(
          "cancelling",
          locale
        ),
        abandoned: m.emailReservationNotCompleted({}, { locale }),
        withdrawn: m.emailReservationWithdrawn({}, { locale }),
      });
      expect(statusNotesIn(locale)).toEqual({
        needs_refund: refundPending,
        recovery_in_progress: beingConfirmed,
        recovery_review: beingChecked,
        refunded: getAdministrationReservationStatusLabel("refunded", locale),
        refund_required: refundPending,
        payment_review: m.emailPaymentBeingChecked({}, { locale }),
        cancelled_in_dotypos: getAdministrationReservationStatusLabel(
          "cancelled",
          locale
        ),
        confirmed_in_dotypos: beingChecked,
        restoration_unfinished: beingChecked,
      });
    }
  );

  test.each(supportedLocales)(
    "shows every amount in currency units in %s",
    async (locale) => {
      const { text } = await renderedLines(
        locale,
        await storedValues(locale, amountsDocument),
        amountsDocument
      );
      const amount = new Intl.NumberFormat(locale, {
        minimumFractionDigits: 2,
      }).format(250.5);

      expect(
        text.split("\n").filter((line) => line !== "" && line !== "-CZK")
      ).toEqual(amounts.map(() => `-${amount}`));
    }
  );

  test("shows amounts stored before this version exactly as they were", async () => {
    const values = amounts.map(({ name, field }) => [
      name,
      { _tag: "Resolved", value: [amountInMinorUnits(field)] } as const,
    ]);
    const { text } = await renderedLines(
      "en-US",
      Object.fromEntries(values),
      amountsDocument
    );

    expect(text.match(/^-25,050$/gm)).toHaveLength(amounts.length);
  });

  test("still sorts a list by its dates, not by their wording", async () => {
    const { text } = await renderedLines("cs-CZ", await storedValues("cs-CZ"));

    expect(text.indexOf(day("cs-CZ", "2026-09-03"))).toBeLessThan(
      text.indexOf(day("cs-CZ", "2026-12-22"))
    );
  });

  test("renders values stored before formats existed exactly as they were", async () => {
    const { subject, text } = await renderedLines("cs-CZ", {
      favorite: { _tag: "Resolved", value: "Open Space" },
      visits: {
        _tag: "Resolved",
        value: [
          {
            typeLabel: "Open Space",
            type: "cowork",
            startsAt: "2026-12-22T19:18:45.265318Z",
            date: "2026-12-22",
            status: { label: "Complete", group: "complete" },
            statusNote: "Cancelled in Dotypos",
            purpose: "business",
            latestPayment: {
              state: "paid",
              refundState: "not_required",
              stateLabel: "Paid",
              providerLabel: "Online payment",
            },
          },
        ],
      },
      codes: { _tag: "Resolved", value: [] },
      claims: {
        _tag: "Resolved",
        value: [{ state: "released", releaseReason: "nexi_payment_failed" }],
      },
      voucher_claims: { _tag: "Resolved", value: [] },
    });

    expect(subject).toBe("Open Space");
    for (const stored of [
      "2026-12-22T19:18:45.265318Z",
      "Complete",
      "complete",
      "Cancelled in Dotypos",
      "Paid",
      "Online payment",
      "business",
      "not_required",
      "released",
      "nexi_payment_failed",
    ])
      expect(text).toContain(stored);
  });
});
