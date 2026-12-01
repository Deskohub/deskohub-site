import { describe, expect, test } from "bun:test";
import { formatMoney } from "@/shared/money/money";
import type { AdministrationPaymentAttempt } from "./administration.service";
import {
  formatAdministrationDateTime,
  formatAdministrationExportDateTime,
  formatAdministrationPlainDate,
  formatAdministrationReservationDate,
  getAdministrationPaymentStatus,
} from "./formatters";

const paidAttempt = {
  amount: { value: 21_750, exponent: 2, currency: "CZK" },
  provider: "nexi",
  refundState: "not_required",
  refundedAmount: null,
  refundedAt: null,
  state: "paid",
  failureCode: null,
  updatedAt: "2026-10-12T06:34:00Z",
} satisfies Pick<
  AdministrationPaymentAttempt,
  | "amount"
  | "failureCode"
  | "provider"
  | "refundState"
  | "refundedAmount"
  | "refundedAt"
  | "state"
  | "updatedAt"
>;

const coworkDay = {
  date: "2026-10-12",
  startsAt: "2026-10-11T22:00:00Z",
  endsAt: "2026-10-12T22:00:00Z",
  type: "cowork",
  product: { kind: "cowork", tier: "reserved-desk" },
} as const;

const overnightStay = {
  ...coworkDay,
  startsAt: "2026-10-12T10:00:00Z",
  endsAt: "2026-10-13T10:00:00Z",
} as const;

describe("administration formatters", () => {
  test("formats dates and cowork reservations in en-US", () => {
    expect(formatAdministrationDateTime("2026-10-12T06:34:00Z", "en-US")).toBe(
      "Oct 12, 2026, 08:34"
    );
    expect(formatAdministrationPlainDate("2026-10-12", "en-US")).toBe(
      "Oct 12, 2026"
    );
    expect(
      formatAdministrationReservationDate(
        { ...coworkDay, startsAt: null, endsAt: null },
        "en-US"
      )
    ).toBe("Oct 12, 2026");
  });

  test("formats dates and cowork reservations in cs-CZ", () => {
    expect(formatAdministrationDateTime("2026-10-12T06:34:00Z", "cs-CZ")).toBe(
      "12. 10. 2026 8:34"
    );
    expect(formatAdministrationPlainDate("2026-10-12", "cs-CZ")).toBe(
      "12. 10. 2026"
    );
    expect(
      formatAdministrationReservationDate(
        { ...coworkDay, startsAt: null, endsAt: null },
        "cs-CZ"
      )
    ).toBe("12. 10. 2026");
  });
});

describe("formatAdministrationReservationDate", () => {
  test("shows an overnight stay's start and end and a cowork day's date", () => {
    for (const locale of ["en-US", "cs-CZ"] as const) {
      const overnight = formatAdministrationReservationDate(
        overnightStay,
        locale
      );

      expect(overnight).toContain(
        formatAdministrationDateTime(overnightStay.startsAt, locale)
      );
      expect(overnight).toContain(
        formatAdministrationDateTime(overnightStay.endsAt, locale)
      );
      expect(formatAdministrationReservationDate(coworkDay, locale)).toBe(
        formatAdministrationPlainDate(coworkDay.date, locale)
      );
    }
  });

  test("shows a noon-to-noon Open Space booking as an overnight stay", () => {
    expect(
      formatAdministrationReservationDate(
        { ...overnightStay, product: { kind: "cowork", tier: "open-space" } },
        "en-US"
      )
    ).toBe(formatAdministrationReservationDate(overnightStay, "en-US"));
  });

  test("shows a noon-to-noon booking of a tier without overnight stays as its date", () => {
    expect(
      formatAdministrationReservationDate(
        { ...overnightStay, product: { kind: "cowork", tier: "profi" } },
        "en-US"
      )
    ).toBe(formatAdministrationPlainDate(overnightStay.date, "en-US"));
  });
});

describe("getAdministrationPaymentStatus", () => {
  test("keeps the attempt state for a payment without a refund", () => {
    expect(getAdministrationPaymentStatus(paidAttempt, "en-US")).toEqual({
      label: "Paid",
      at: "2026-10-12T06:34:00Z",
      refunded: false,
      retainedAmount: null,
      needsRefund: false,
    });
  });

  test("flags a payment that still has to be refunded", () => {
    expect(
      getAdministrationPaymentStatus(
        {
          ...paidAttempt,
          refundState: "required",
        },
        "en-US"
      )
    ).toMatchObject({ label: "Paid", refunded: false, needsRefund: true });
  });

  test("replaces the paid state with the full refund and its time", () => {
    expect(
      getAdministrationPaymentStatus(
        {
          ...paidAttempt,
          refundState: "refunded",
          refundedAmount: paidAttempt.amount,
          refundedAt: "2026-10-12T09:00:00Z",
        },
        "en-US"
      )
    ).toEqual({
      label: "Refunded",
      at: "2026-10-12T09:00:00Z",
      refunded: true,
      retainedAmount: null,
      needsRefund: false,
    });
  });

  test("names the refunded amount and keeps the rest of a partial refund", () => {
    expect(
      getAdministrationPaymentStatus(
        {
          ...paidAttempt,
          refundState: "refunded",
          refundedAmount: { ...paidAttempt.amount, value: 10_000 },
          refundedAt: "2026-10-12T09:00:00Z",
        },
        "en-US"
      )
    ).toEqual({
      label: `Partially refunded ${formatMoney(
        {
          ...paidAttempt.amount,
          value: 10_000,
        },
        "en-US"
      )}`,
      at: "2026-10-12T09:00:00Z",
      refunded: true,
      retainedAmount: { value: 11_750, exponent: 2, currency: "CZK" },
      needsRefund: false,
    });
  });

  test("labels the payment state in the route locale", () => {
    expect(getAdministrationPaymentStatus(paidAttempt, "cs-CZ").label).toBe(
      "Zaplaceno"
    );
    expect(
      getAdministrationPaymentStatus(
        { ...paidAttempt, state: "expired" },
        "cs-CZ"
      ).label
    ).toBe("Nezdařilo se");
  });

  test("labels a payment the hold cleanup abandoned", () => {
    expect(
      getAdministrationPaymentStatus(
        {
          ...paidAttempt,
          state: "cancelled",
          failureCode: "payment_abandoned_after_provider_cutoff",
        },
        "en-US"
      ).label
    ).toBe("Abandoned");
  });

  test("labels refunds in the route locale", () => {
    const refunded = {
      ...paidAttempt,
      refundState: "refunded",
      refundedAt: "2026-10-12T09:00:00Z",
    } as const;
    expect(
      getAdministrationPaymentStatus(
        { ...refunded, refundedAmount: paidAttempt.amount },
        "cs-CZ"
      ).label
    ).toBe("Vráceno");
    const refundedAmount = { ...paidAttempt.amount, value: 10_000 };
    expect(
      getAdministrationPaymentStatus({ ...refunded, refundedAmount }, "cs-CZ")
        .label
    ).toBe(`Částečně vráceno ${formatMoney(refundedAmount, "cs-CZ")}`);
  });
});

describe("export values", () => {
  test("writes date-times on Prague time in summer and winter", () => {
    expect(formatAdministrationExportDateTime("2026-08-20T08:00:00Z")).toBe(
      "2026-08-20 10:00"
    );
    expect(formatAdministrationExportDateTime("2026-01-15T23:30:00Z")).toBe(
      "2026-01-16 00:30"
    );
  });
});
