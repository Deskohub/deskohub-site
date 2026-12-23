import { describe, expect, test } from "bun:test";
import type { AdministrationReservationDetailType } from "@deskohub/workspace-admin-api";
import {
  getInvoiceSourceLabel,
  planInvoiceCancellation,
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
        expect(planned.prompt.includes(reservation.reservation.id)).toBe(
          showsReservation
        );
        expect(planned.input.reservation).toEqual(
          showsReservation ? flags : undefined
        );
      }
    }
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
