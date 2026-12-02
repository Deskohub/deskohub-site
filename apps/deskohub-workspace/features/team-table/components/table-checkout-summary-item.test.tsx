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
import { formatTeamTableDuration } from "../team-table-duration";
import { TableCheckoutSummaryItem } from "./table-checkout-summary-item";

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
  test.each([45, 60, 90])(
    "shows the same booking charge for %i minutes",
    (minutes) => {
      const view = renderSummary(minutes);
      expect(
        amountBeside(view, m.reservationTableBookingLine({}, { locale }))
      ).toBe(czk(40_000));
      expect(
        view.queryByText(m.reservationTableFirstHourLine({}, { locale }))
      ).toBeNull();
    }
  );

  test("keeps the short-booking price and note for historical usage", () => {
    const view = render(
      <TableCheckoutSummaryItem
        item={{
          key: "historical-short-table",
          product: { kind: "table", seats: 4, durationMinutes: 45 },
          amount: currencyCZK(30_000),
          baseAmount: currencyCZK(24_000),
          usageAmount: currencyCZK(6_000),
        }}
        locale={locale}
      />
    );
    expect(
      amountBeside(
        view,
        m.reservationTableShortBookingLine(
          { duration: formatTeamTableDuration(45, locale) },
          { locale }
        )
      )
    ).toBe(czk(30_000));
    expect(
      view.getByText(m.reservationTableShortBookingNote({}, { locale }))
    ).toBeDefined();
  });

  test("keeps the first hour and additional time for a historical booking", () => {
    const view = render(
      <TableCheckoutSummaryItem
        item={{
          key: "historical-table",
          product: { kind: "table", seats: 4, durationMinutes: 90 },
          amount: currencyCZK(36_000),
          baseAmount: currencyCZK(24_000),
          usageAmount: currencyCZK(12_000),
        }}
        locale={locale}
      />
    );
    expect(
      amountBeside(view, m.reservationTableFirstHourLine({}, { locale }))
    ).toBe(czk(32_000));
    expect(
      amountBeside(
        view,
        m.reservationTableAdditionalTimeLine(
          { duration: formatTeamTableDuration(30, locale) },
          { locale }
        )
      )
    ).toBe(czk(4_000));
  });

  test("shows the booking charge and subtracts the discount", () => {
    const view = renderSummary(120, { percent: 50 });
    expect(
      amountBeside(view, m.reservationTableBookingLine({}, { locale }))
    ).toBe(czk(40_000));
    expect(
      amountBeside(view, m.checkoutSummaryItemCustomerDiscount({}, { locale }))
    ).toBe(czk(-20_000));
  });
});
