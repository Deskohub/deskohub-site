import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { Effect, Schema } from "effect";
import { getTableCheckoutSummary } from "@/features/checkout/checkout-summary-table";
import { CheckoutSummary } from "@/features/checkout/components/checkout-summary";
import { getTableReservationQuote } from "@/features/checkout/reservation-quote-table";
import { discountIdSchema } from "@/features/discounts/contracts";
import { m } from "@/features/i18n";
import { currencyCZK } from "@/shared/money/currencies";
import { formatMoney } from "@/shared/money/money";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";

registerWorkspaceComponentTestEnv();
afterEach(cleanup);
afterAll(unregisterWorkspaceComponentTestEnv);

const locale = "en-US";
const startsAt = "2099-06-10T07:00:00Z";
const endsAtAfter = (minutes: number) =>
  new Date(Date.parse(startsAt) + minutes * 60_000).toISOString();

const renderSummary = (
  minutes: number,
  discount?: { readonly percent: number }
) => {
  const reservation = {
    kind: "table" as const,
    seats: 4,
    startsAt,
    endsAt: endsAtAfter(minutes),
  };
  const undiscounted = Effect.runSync(getTableReservationQuote(reservation))
    .payment.undiscountedPrice;
  const discounted =
    discount &&
    currencyCZK((undiscounted.value * (100 - discount.percent)) / 100);
  const quote = Effect.runSync(
    getTableReservationQuote(reservation, {
      discountQuote: discounted && {
        product: { kind: "table", seats: 4, durationMinutes: minutes },
        discountableSubtotal: undiscounted,
        discounts: [
          {
            discount: {
              id: Schema.decodeUnknownSync(discountIdSchema)("table-sale"),
              label: "Table sale",
              adjustment: {
                kind: "percentage" as const,
                basisPoints: (discount?.percent ?? 0) * 100,
              },
            },
            subtotalBefore: undiscounted,
            amount: currencyCZK(undiscounted.value - discounted.value),
            subtotalAfter: discounted,
          },
        ],
        totalDiscount: currencyCZK(undiscounted.value - discounted.value),
        discountedSubtotal: discounted,
      },
    })
  );
  return render(
    <CheckoutSummary locale={locale} summary={getTableCheckoutSummary(quote)} />
  );
};

const amountBeside = (
  view: ReturnType<typeof render>,
  label: string
): string | null | undefined =>
  view.getByText(label).closest("div")?.querySelector(".tabular-nums")
    ?.textContent;

const czk = (value: number) => formatMoney(currencyCZK(value), locale);

describe("Team Table checkout summary", () => {
  test("shows a one-hour booking as the first hour only", () => {
    const view = renderSummary(60);
    expect(
      amountBeside(view, m.reservationTableFirstHourLine({}, { locale }))
    ).toBe(czk(32_000));
    expect(
      view.queryByText(
        m.reservationTableAdditionalTimeLine({ minutes: 0 }, { locale })
      )
    ).toBeNull();
  });

  test("adds the time after the first hour as its own line", () => {
    const view = renderSummary(90);
    expect(
      amountBeside(view, m.reservationTableFirstHourLine({}, { locale }))
    ).toBe(czk(32_000));
    expect(
      amountBeside(
        view,
        m.reservationTableAdditionalTimeLine({ minutes: 30 }, { locale })
      )
    ).toBe(czk(4_000));
  });

  test("shows a booking under an hour as one exact line with a note", () => {
    const view = renderSummary(45);
    expect(
      amountBeside(
        view,
        m.reservationTableShortBookingLine({ minutes: 45 }, { locale })
      )
    ).toBe(czk(30_000));
    expect(
      view.getByText(m.reservationTableShortBookingNote({}, { locale }))
    ).toBeDefined();
    expect(
      view.queryByText(m.reservationTableFirstHourLine({}, { locale }))
    ).toBeNull();
  });

  test("keeps the regular lines and subtracts the discount", () => {
    const view = renderSummary(120, { percent: 50 });
    expect(
      amountBeside(view, m.reservationTableFirstHourLine({}, { locale }))
    ).toBe(czk(32_000));
    expect(
      amountBeside(
        view,
        m.reservationTableAdditionalTimeLine({ minutes: 60 }, { locale })
      )
    ).toBe(czk(8_000));
    expect(
      amountBeside(view, m.checkoutSummaryItemCustomerDiscount({}, { locale }))
    ).toBe(formatMoney(currencyCZK(-20_000), locale));
  });
});
