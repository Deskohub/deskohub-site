import { expect, mock, test } from "bun:test";
import { DotyposTableIdSchema } from "@deskohub/dotypos";
import { getLegalDocumentSummary } from "@deskohub/workspace-domain/features/legal/legal-document-summaries";
import { renderToStaticMarkup } from "react-dom/server";
import { m } from "@/features/administration/i18n";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import { legalEvidenceEventIdSchema } from "@/features/checkout/legal-evidence";
import { orderIdSchema } from "@/features/order";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { RouteLocaleProvider } from "@/shared/i18n/route-locale";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import type { AdminPassDetail } from "./pass-reads";

mock.module("@/features/i18n/server/request-locale", () => ({
  getRequestLocale: () => Promise.resolve("en-US"),
}));
mock.module("./pass-page-data.server", () => ({
  loadAdminPass: mock(),
}));

const { AdminPassDetailView } = await import("./pass-detail-screen");
const { passValidityRange } = await import("./pass-presentation");

const detail: AdminPassDetail & {
  readonly deskLabels: ReadonlyMap<never, string>;
} = {
  pass: {
    id: orderIdSchema.make(crypto.randomUUID()),
    product: "unlimited",
    tier: "reserved-desk",
    entryCount: null,
    entriesLeft: null,
    day: null,
    status: "pending_payment",
    paid: null,
    complimentary: false,
    claimed: null,
    holder: { customerId: null, name: null, email: null, deleted: false },
    buyer: null,
    validFrom: plainDateStringSchema.make("2026-11-01"),
    validUntil: plainDateStringSchema.make("2026-12-01"),
    accessEndsOn: null,
  },
  today: plainDateStringSchema.make("2026-10-01"),
  accessEndsOn: null,
  storedStatus: "pending_payment",
  paymentState: "not_started",
  fulfillmentState: "not_started",
  activePaymentAttemptId: null,
  createdAt: "2026-10-01T12:00:00Z",
  paidAt: null,
  coffee: false,
  monitor: null,
  attempts: [],
  consent: [],
  withdrawal: null,
  claims: [],
  days: [],
  moves: [],
  deskLabels: new Map(),
};

test("uses the shortened access period and shows an empty period for withdrawal before start", () => {
  const shortened = {
    ...detail.pass,
    accessEndsOn: plainDateStringSchema.make("2026-11-15"),
  };
  expect(passValidityRange(shortened, "en-US")).toContain("Nov 14, 2026");
  expect(
    passValidityRange(
      { ...shortened, accessEndsOn: shortened.validFrom },
      "en-US"
    )
  ).toBe("No access days");
});

test("shows the creation time without a claim badge on a pending order", () => {
  const html = renderToStaticMarkup(
    <RouteLocaleProvider locale="en-US">
      <AdminPassDetailView detail={detail} locale="en-US" />
    </RouteLocaleProvider>
  );
  expect(html).toContain("Created");
  expect(html).not.toContain("Claimed");
  expect(html).not.toContain("Not claimed yet");
  expect(html).not.toContain("Purchased");
});

test("shows the early start request of a buyer who made one", () => {
  const consent = (
    acknowledgements: AdminPassDetail["consent"][number]["acknowledgements"]
  ) =>
    renderToStaticMarkup(
      <RouteLocaleProvider locale="en-US">
        <AdminPassDetailView
          detail={{
            ...detail,
            consent: [
              {
                id: legalEvidenceEventIdSchema.make("synthetic-evidence"),
                documentKey: "termsAndConditions",
                documentPath: "/terms",
                accepted: true,
                acceptedAt: detail.createdAt,
                acknowledgements,
              },
            ],
          }}
          locale="en-US"
        />
      </RouteLocaleProvider>
    );
  const requested = m.passesEarlyStart({}, { locale: "en-US" });
  expect(consent({ earlyPerformanceConsent: true })).toContain(requested);
  expect(consent({})).not.toContain(requested);
});

test.each(["en-US", "cs-CZ", "hi-IN"] as const)(
  "names every accepted document in the staff member's language in %s",
  (locale) => {
    const documents = [
      ["termsAndConditions", "/en-US/terms-and-conditions"],
      ["operatingRules", "/en-US/operating-rules"],
      // A key added later, known only by its published path or not at all.
      ["houseRules", "/de-DE/privacy-policy"],
      ["somethingLater", "/en-US/something-later"],
    ] as const;
    const html = renderToStaticMarkup(
      <RouteLocaleProvider locale={locale}>
        <AdminPassDetailView
          detail={{
            ...detail,
            consent: documents.map(([documentKey, documentPath]) => ({
              id: legalEvidenceEventIdSchema.make(documentKey),
              documentKey,
              documentPath,
              accepted: true,
              acceptedAt: detail.createdAt,
              acknowledgements: null,
            })),
          }}
          locale={locale}
        />
      </RouteLocaleProvider>
    );
    for (const key of [
      "terms-and-conditions",
      "operating-rules",
      "privacy-policy",
    ] as const) {
      expect(html).toContain(getLegalDocumentSummary(locale, key).title);
    }
    expect(html).toContain(m.passesConsentDocument({}, { locale }));
    for (const [key, path] of documents) {
      expect(html).not.toContain(path);
      expect(html).not.toContain(`>${key}<`);
    }
  }
);

test("shows the claim badge on an issued self-purchase", () => {
  const html = renderToStaticMarkup(
    <RouteLocaleProvider locale="en-US">
      <AdminPassDetailView
        detail={{
          ...detail,
          pass: { ...detail.pass, status: "active", claimed: true },
          storedStatus: "active",
          paymentState: "paid",
          fulfillmentState: "fulfilled",
          paidAt: detail.createdAt,
        }}
        locale="en-US"
      />
    </RouteLocaleProvider>
  );
  expect(html).toContain("Claimed");
  expect(html).toContain("Purchased");
});

test("names the desk of the member's next day and skips days without a table", () => {
  const day = (
    date: string,
    desk: string | null,
    status: AdminPassDetail["days"][number]["status"] = "confirmed"
  ) => ({
    id: workspaceReservationIdSchema.make(crypto.randomUUID()),
    date: plainDateStringSchema.make(date),
    tableId: desk === null ? null : DotyposTableIdSchema.make(desk),
    accessIssued: false,
    status,
  });
  const headerDesk = (today: string, days: AdminPassDetail["days"]) =>
    renderToStaticMarkup(
      <RouteLocaleProvider locale="en-US">
        <AdminPassDetailView
          detail={{
            ...detail,
            today: plainDateStringSchema.make(today),
            days,
          }}
          locale="en-US"
        />
      </RouteLocaleProvider>
    ).match(/<header[\s\S]*?<\/header>/)?.[0];
  const days = [
    day("2026-11-01", "desk-first"),
    day("2026-11-02", "desk-cancelled", "cancelled"),
    day("2026-11-03", null),
    day("2026-11-04", "desk-moved"),
    day("2026-11-05", "desk-last"),
  ];

  expect(headerDesk("2026-10-01", days)).toContain("desk-first");
  expect(headerDesk("2026-11-02", days)).toContain("desk-moved");
  expect(headerDesk("2026-12-01", days)).toContain("desk-last");
  expect(headerDesk("2026-10-01", [day("2026-11-01", null)])).not.toContain(
    "desk-"
  );
});

test("a payment whose money staff have to settle is announced with its Nexi order", () => {
  const alerts = (
    unsettledProblem?: AdminPassDetail["attempts"][number]["unsettledProblem"]
  ) =>
    renderToStaticMarkup(
      <RouteLocaleProvider locale="en-US">
        <AdminPassDetailView
          detail={{
            ...detail,
            attempts: [
              {
                id: paymentAttemptIdSchema.make("synthetic-attempt"),
                state: "failed",
                provider: "nexi",
                providerOrderId: "synthetic-nexi-order",
                refundState: "not_required",
                refundTargetValue: null,
                refundedAmountValue: null,
                refundedAt: null,
                value: 350_000,
                exponent: 2,
                currency: "CZK",
                createdAt: detail.createdAt,
                ...(unsettledProblem !== undefined && { unsettledProblem }),
              },
            ],
          }}
          locale="en-US"
        />
      </RouteLocaleProvider>
    ).match(/<div[^>]*role="alert"[\s\S]*?<\/div>/g) ?? [];

  const notices = (
    ["not_captured", "mismatch", "partly_refunded"] as const
  ).map((problem) => alerts(problem));
  for (const notice of notices) {
    expect(notice).toHaveLength(1);
    expect(notice[0]).toContain("synthetic-nexi-order");
  }
  expect(new Set(notices.flat()).size).toBe(3);
  expect(alerts(null)).toEqual([]);
  expect(alerts()).toEqual([]);
});
