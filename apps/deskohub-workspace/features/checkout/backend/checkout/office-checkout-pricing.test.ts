import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { describe, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  getOfficeAdvertisedPriceReservation,
  officeReservationOrderSchema,
} from "@deskohub/workspace-domain/features/reservation/office-reservation.i18n";
import { Effect, Schema } from "effect";
import { getWorkspaceOfficePrice } from "@/features/checkout/product-catalog";
import { calendarSaleDiscountServiceLayer } from "@/features/discounts/calendar-sale.test-utils";
import { discountAdvertisementQuoteCodec } from "@/features/discounts/contracts";
import type { DiscountService } from "@/features/discounts/discount.service";
import { DiscountServiceMock } from "@/features/discounts/discount.service.mock";
import { getCurrentWorkspaceDate } from "@/features/reservation/reservation-date";
import { officeCheckoutPricing } from "./office-checkout-pricing";

const startsOn = getCurrentWorkspaceDate().add({ days: 1 });
const reservation = Schema.decodeUnknownSync(
  officeReservationOrderSchema("CZ")
)({
  kind: "office",
  startsOn: startsOn.toString(),
  endsOn: startsOn.add({ days: 1 }).toString(),
  seats: 3,
  name: "Ada Lovelace",
  email: testEmailAddress("ada"),
  phone: "+420 777 777 777",
});
const advertisedReservation = getOfficeAdvertisedPriceReservation(reservation);
const product = { kind: "office", seats: 3, dayCount: 2 } as const;
const money = getWorkspaceOfficePrice(product);
const advertisementQuote = discountAdvertisementQuoteCodec.make({
  product,
  discountableSubtotal: money,
  discounts: [],
  totalDiscount: { ...money, value: 0 },
  discountedSubtotal: money,
});

const saleLastDay = startsOn.add({ days: 1 });
const calendarSaleDiscounts = calendarSaleDiscountServiceLayer({
  calendarId: "office-range",
  firstDay: startsOn.subtract({ days: 2 }),
  lastDay: saleLastDay,
  labels: { "en-US": "Office sale", "cs-CZ": "Sleva na kanceláře" },
  products: [{ kind: "office" }],
});

const runWithDiscounts = <A, E>(
  effect: Effect.Effect<A, E, DiscountService>,
  discounts: ReturnType<typeof DiscountServiceMock>
) => effect.pipe(Effect.provide(discounts), Effect.runPromise);

describe("office checkout pricing", () => {
  test("quotes with the exact seat and inclusive-day product identity", async () => {
    const discoverAdvertisedDiscounts = mock(() =>
      Effect.succeed({ quote: advertisementQuote, complete: true })
    );

    const result = await runWithDiscounts(
      Effect.gen(function* () {
        const pricing = yield* officeCheckoutPricing;
        return yield* pricing.quoteAdvertisement({
          reservation: advertisedReservation,
          locale: "en-US",
        });
      }),
      DiscountServiceMock({ discoverAdvertisedDiscounts })
    );

    expect(discoverAdvertisedDiscounts).toHaveBeenCalledWith({
      product,
      discountableSubtotal: money,
      firstServiceDate: reservation.startsOn,
      lastServiceDate: reservation.endsOn,
      locale: "en-US",
      bookedAt: expect.any(Temporal.Instant),
    });
    expect(result.quote.payment.expectedPrice).toEqual(money);
    expect(result.discountsComplete).toBeTrue();
  });

  test.each([
    ["ends on the sale's last day", 1, 1],
    ["extends past the sale's last day", 2, 0],
  ] as const)(
    "applies a calendar sale only when the office range %s",
    async (_label, extraDays, expectedDiscounts) => {
      const rangeReservation = Schema.decodeUnknownSync(
        officeReservationOrderSchema("CZ")
      )({
        ...reservation,
        endsOn: startsOn.add({ days: extraDays }).toString(),
      });

      const result = await Effect.gen(function* () {
        const pricing = yield* officeCheckoutPricing;
        return yield* pricing.quoteAdvertisement({
          reservation: getOfficeAdvertisedPriceReservation(rangeReservation),
          locale: "en-US",
        });
      }).pipe(Effect.provide(calendarSaleDiscounts), Effect.runPromise);

      expect(result.quote.payment.discounts).toHaveLength(expectedDiscounts);
    }
  );
});
