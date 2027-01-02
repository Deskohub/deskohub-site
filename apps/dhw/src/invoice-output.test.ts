import { describe, expect, test } from "bun:test";
import type { AdministrationReservationDetailType } from "@deskohub/workspace-admin-api";
import {
  formatInvoiceCancellation,
  formatInvoicePartialCredit,
  formatInvoicePaymentPrompt,
  getInvoiceSourceLabel,
  getInvoiceStateLabel,
  planInvoiceCancellation,
  planInvoicePartialCredit,
  planReservationInvoiceConsequences,
} from "./invoice-output";

const reservation = {
  reservation: {
    id: "01980000-0000-7000-8000-0000000000d2",
    date: "2026-11-20",
    startsAt: null,
    typeLabel: "Meeting room",
    customer: null,
    customerId: "customer-d1",
    status: { label: "Confirmed" },
  },
  factsVersion: "synthetic-facts",
  paymentFacts: {
    funding: "paid",
    amounts: [
      {
        paid: { value: 45_000, exponent: 2, currency: "CZK" },
        returned: { value: 10_000, exponent: 2, currency: "CZK" },
        toReturn: { value: 35_000, exponent: 2, currency: "CZK" },
        dropped: { value: 0, exponent: 2, currency: "CZK" },
      },
    ],
    passEntry: null,
  },
} as unknown as AdministrationReservationDetailType;

describe("planInvoiceCancellation", () => {
  const plans = (["owed", "not_owed"] as const).flatMap((customerNotice) =>
    (
      [
        "none",
        "cancels_reservation",
        "already_cancelled",
        "cancellation_in_progress",
      ] as const
    ).map((reservationPlan) => ({
      customerNotice,
      reservation: reservationPlan,
      passStaysActive: null,
    }))
  );

  test("confirms exactly the consequences its prompt shows", () => {
    for (const plan of plans) {
      for (const flags of [
        { sendCancellationEmail: false },
        { sendCancellationEmail: true },
      ]) {
        const planned = planInvoiceCancellation({
          invoiceNumber: "WS-FV-2026-000009",
          plan,
          reservation:
            plan.reservation === "cancels_reservation" ? reservation : null,
          flags,
        });
        const showsReservation = planned.consequences.includes(
          "reservation_cancellation"
        );

        expect(planned.input.confirmedCustomerNotice).toBe(
          planned.consequences.includes("customer_notice")
        );
        expect(planned.consequences.includes("customer_notice")).toBe(
          plan.customerNotice === "owed"
        );
        expect(showsReservation).toBe(
          plan.reservation === "cancels_reservation"
        );
        for (const fact of [reservation.reservation.id, "450 CZK", "350 CZK"])
          expect(planned.prompt.includes(fact)).toBe(showsReservation);
        expect(planned.input.reservation).toEqual(
          showsReservation
            ? { ...flags, confirmedFactsVersion: "synthetic-facts" }
            : undefined
        );
      }
    }
  });

  test("includes optional eventDate in input and prompt only when provided", () => {
    const basePlan = {
      customerNotice: "not_owed" as const,
      reservation: "none" as const,
      passStaysActive: null,
    };
    const withoutDate = planInvoiceCancellation({
      invoiceNumber: "WS-FV-2026-000009",
      plan: basePlan,
      reservation: null,
      flags: { sendCancellationEmail: false },
    });
    const withDate = planInvoiceCancellation({
      invoiceNumber: "WS-FV-2026-000009",
      plan: basePlan,
      reservation: null,
      flags: { sendCancellationEmail: false, eventDate: "2026-12-31" },
    });

    expect(withoutDate.input.eventDate).toBeUndefined();
    expect(withDate.input.eventDate).toBe("2026-12-31");
    expect(withDate.prompt).toContain("2026-12-31");
    expect(withoutDate.prompt).not.toContain("2026-12-31");
  });
});

describe("a pass invoice", () => {
  const promptFor = (passStaysActive: "entry-pack" | "unlimited" | null) =>
    planInvoiceCancellation({
      invoiceNumber: "WS-FV-2026-000009",
      plan: {
        customerNotice: "not_owed",
        reservation: "none",
        passStaysActive,
      },
      reservation: null,
      flags: { sendCancellationEmail: false },
    });

  test("warns in the prompt about the active pass and confirms nothing more", () => {
    const [plain, pack, unlimited] = [
      promptFor(null),
      promptFor("entry-pack"),
      promptFor("unlimited"),
    ];

    for (const [warned, product] of [
      [pack, "Entry pack"],
      [unlimited, "Unlimited pass"],
    ] as const) {
      expect(plain.prompt).not.toContain(product);
      expect(warned.prompt.split("\n")).toHaveLength(
        plain.prompt.split("\n").length + 1
      );
      expect(warned.prompt).toContain(product);
      expect(warned.input).toEqual(plain.input);
    }
  });

  test("is named by its product, and any other invoice by its source", () => {
    const label = (passProduct: "entry-pack" | "unlimited" | null) =>
      getInvoiceSourceLabel({ source: "legacy", passProduct });

    expect(label(null)).toBe("legacy");
    expect(label("entry-pack")).toContain("Entry pack");
    expect(label("unlimited")).toContain("Unlimited");
  });
});

describe("planReservationInvoiceConsequences", () => {
  test("confirms a live invoice and its notice, and nothing without one", () => {
    const invoice = (
      state: "live" | "cancelled",
      customerNotice: "owed" | "not_owed"
    ) => ({
      id: "01980000-0000-7000-8000-0000000000d1" as never,
      invoiceNumber: "WS-FV-2026-000001",
      state,
      archived: false,
      customerNotice,
    });

    const planned = [
      invoice("live", "owed"),
      invoice("live", "not_owed"),
      invoice("cancelled", "owed"),
      null,
    ].map(planReservationInvoiceConsequences);

    expect(
      planned.map(({ confirmedConsequences }) => confirmedConsequences)
    ).toEqual([
      { invoice: true, customerNotice: true },
      { invoice: true, customerNotice: false },
      { invoice: false, customerNotice: false },
      { invoice: false, customerNotice: false },
    ]);
    expect(planned.map(({ lines }) => lines.length)).toEqual([2, 1, 0, 0]);
  });
});

describe("partial credit notes and customer-withdrawal cancellations", () => {
  test("planInvoicePartialCredit carries amount, requestId, and customerNotice confirmation", () => {
    const planned = planInvoicePartialCredit({
      invoiceNumber: "WS-FV-2026-000010",
      currency: "CZK",
      creditedAmount: "250.00",
      requestId: "01980000-0000-7000-8000-0000000000aa",
      plan: {
        customerNotice: "owed",
        reservation: "none",
        passStaysActive: null,
        remainingAmount: "750.00",
      },
    });

    expect(planned.input).toEqual({
      amount: "250.00",
      confirmedCustomerNotice: true,
      requestId: "01980000-0000-7000-8000-0000000000aa",
    });
    expect(planned.prompt).toContain("250.00 CZK");
    expect(planned.prompt).toContain("750.00 CZK");

    const withDate = planInvoicePartialCredit({
      invoiceNumber: "WS-FV-2026-000010",
      currency: "CZK",
      creditedAmount: "250.00",
      eventDate: "2026-12-31",
      requestId: "01980000-0000-7000-8000-0000000000ab",
      plan: {
        customerNotice: "not_owed",
        reservation: "none",
        passStaysActive: null,
        remainingAmount: "750.00",
      },
    });
    expect(withDate.input.eventDate).toBe("2026-12-31");
    expect(withDate.prompt).toContain("2026-12-31");
  });

  test("formats partial credit notes, customer-withdrawal cancellations, and partially credited state", () => {
    const partialCredit = {
      id: "01980000-0000-7000-8000-0000000000ab" as never,
      documentNumber: "WS-OD-2026-000011",
      issuedAt: "2026-11-20T10:00:00Z",
      creditedAmount: "250.00",
      currency: "CZK",
      cause: "customer_withdrawal" as const,
      source: "customer-withdrawal" as const,
      actor: null,
      pdfUrl:
        "/admin/invoices/inv-1/credit-notes/01980000-0000-7000-8000-0000000000ab/pdf",
      notices: {
        customer: "accepted" as const,
        internal: "accepted" as const,
        needsAttention: false,
      },
    };
    const formattedPartial = formatInvoicePartialCredit(partialCredit);
    expect(formattedPartial).toContain("WS-OD-2026-000011");
    expect(formattedPartial).toContain("-250.00 CZK");
    expect(formattedPartial).not.toContain("null");

    const formattedWithdrawalCancel = formatInvoiceCancellation({
      cancelledAt: "2026-11-21T10:00:00Z",
      cause: "invoice_cancellation",
      source: "admin-ui",
      actor: "",
      initiatedBy: "customer_withdrawal",
      correctiveDocumentNumber: "WS-OD-2026-000012",
      correctiveDocumentIssuedAt: "2026-11-21T10:00:00Z",
      correctiveDocumentPdfUrl: "/admin/invoices/inv-1/corrective-document",
      notices: {
        customer: "accepted",
        internal: "accepted",
        needsAttention: false,
      },
    });
    expect(formattedWithdrawalCancel).toContain("WS-OD-2026-000012");
    expect(formattedWithdrawalCancel).not.toContain("via admin-ui");

    expect(
      getInvoiceStateLabel({
        archivedAt: null,
        cancellation: null,
        partialCredits: [partialCredit],
      })
    ).not.toBe("Live");

    const plainPrompt = formatInvoicePaymentPrompt(
      {
        invoiceNumber: "WS-FV-2026-000010",
        currency: "CZK",
      },
      "2026-11-22"
    );
    const creditedPrompt = formatInvoicePaymentPrompt(
      {
        invoiceNumber: "WS-FV-2026-000010",
        currency: "CZK",
        partialCredits: [partialCredit],
        remainingAmount: "750.00",
      },
      "2026-11-22"
    );
    expect(plainPrompt).not.toContain("Remaining balance");
    expect(creditedPrompt).toContain("750.00 CZK");
  });
});
