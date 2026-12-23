import "@/shared/testing/workspace-test-env";
import { describe, expect, test } from "bun:test";
import {
  EmailDocument,
  EmailValueSnapshot,
  selectedEmailCustomerShape as selectedEmailCustomerFields,
} from "@deskohub/workspace-admin-api";
import {
  CustomerActivityReads,
  deliveryCustomerValueSource,
} from "@deskohub/workspace-backend/features/emails/values/customer/customer-value-source.service";
import { customerValueSnapshot } from "@deskohub/workspace-backend/features/emails/values/preparation/email-value-generation";
import {
  getAdministrationPaymentAttemptStateLabel,
  getAdministrationPaymentProviderLabel,
  getAdministrationPaymentStateLabel,
} from "@deskohub/workspace-domain/features/administration/payment-presentation";
import { getAdministrationReservationStatusLabel } from "@deskohub/workspace-domain/features/administration/reservation-presentation";
import { getAdministrationReservationProductTitle } from "@deskohub/workspace-domain/features/administration/reservation-product";
import { Effect, Layer, Result, Schema } from "effect";
import { render, toPlainText } from "react-email";
import type { AdministrationCustomerActivity } from "@/features/administration/administration.service";
import { m as administrationMessages } from "@/features/administration/i18n";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import {
  adminCustomer,
  adminCustomerCode,
  adminCustomerProfile,
} from "@/features/discounts/admin/customer-admin-fixtures.test-utils";
import { DiscountAdministration } from "@/features/discounts/admin/discount-administration.service";
import { renderEmailContent } from "@/features/emails/body/email-content";
import type { Locale } from "@/features/i18n";
import { dotyposCustomerIdSchema } from "@/features/reservation/dotypos-customer";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import { CustomerValues } from "./customer-values.service";

const customerId = Schema.decodeUnknownSync(dotyposCustomerIdSchema)(
  "synthetic-customer"
);
const product = { kind: "cowork", tier: "open-space" } as const;

const payment = {
  id: paymentAttemptIdSchema.make("019c0000-0000-7000-8000-0000000000aa"),
  state: "failed",
  refundState: "not_required",
  providerOrderId: null,
  provider: "nexi",
  providerLabel: "Online payment",
  stateLabel: "Unsuccessful",
  failureCode: null,
  amount: { value: 25_000, exponent: 2, currency: "CZK" },
  refundTarget: null,
  refundedAmount: null,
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
  purpose: null,
  status: { group: "complete", code: "complete", label: "Complete" },
  statusNote: null,
  statusNoteCode: null,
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
  transactions: [],
  reservationHistoryTruncated: false,
  transactionHistoryTruncated: false,
  marketingConsent: null,
  stats: {
    reservationCount: 2,
    favoriteProduct: getAdministrationReservationProductTitle(product, "en-US"),
    favoriteReservationProduct: product,
    revenue: [],
    discountSavings: [],
  },
};

const profile = adminCustomerProfile({
  customer: adminCustomer({ id: customerId, displayName: "Synthetic" }),
  codes: [
    adminCustomerCode({
      serviceDateFrom: plainDateStringSchema.make("2026-10-05"),
    }),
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
  ["latestPayment", "state"],
  ["latestPayment", "stateLabel"],
  ["latestPayment", "providerLabel"],
] as const;
const codeFields = [
  ["discountLabel"],
  ["validFrom"],
  ["serviceDateFrom"],
] as const;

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
  ],
  translations: { "cs-CZ": texts, "en-US": texts, "de-DE": texts },
  values: Object.entries(source).map(([name, selection]) => ({
    name,
    source: selection,
    customerShape: selectedEmailCustomerFields(selection),
  })),
});

/** Snapshots as delivery stores them and reads them back. */
const storedValues = (locale: Locale) =>
  Effect.forEach(document.values, (definition) => {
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
  values: Record<string, EmailValueSnapshot>
) => {
  const content = Result.getOrThrow(
    renderEmailContent({ document, locale, values })
  );
  const html = await render(content.body);
  return { subject: content.subject, text: toPlainText(html) };
};

const day = (locale: Locale, date: string) =>
  new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeZone: "UTC",
  }).format(new Date(`${date}T12:00:00Z`));

describe("customer values in the recipient's language", () => {
  test.each(["cs-CZ", "de-DE", "en-US"] as const)(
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
        locale === "en-US" ? "8:18" : "20:18",
        getAdministrationReservationStatusLabel("complete", locale),
        administrationMessages.administrationFilterReservationStatusComplete(
          {},
          { locale }
        ),
        getAdministrationPaymentAttemptStateLabel("failed", locale),
        getAdministrationPaymentStateLabel(payment, locale),
        getAdministrationPaymentProviderLabel("nexi", locale),
        locale === "cs-CZ" ? "Letní sleva" : "Summer discount",
        day(locale, "2026-08-01"),
        day(locale, "2026-10-05"),
      ])
        expect(text).toContain(shown);
      expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}/);
      expect(text).not.toContain("cowork\n");
    }
  );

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
            latestPayment: {
              state: "paid",
              stateLabel: "Paid",
              providerLabel: "Online payment",
            },
          },
        ],
      },
      codes: { _tag: "Resolved", value: [] },
    });

    expect(subject).toBe("Open Space");
    for (const stored of [
      "2026-12-22T19:18:45.265318Z",
      "Complete",
      "complete",
      "Paid",
      "Online payment",
    ])
      expect(text).toContain(stored);
  });
});
