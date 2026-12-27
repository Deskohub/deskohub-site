import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { getWorkspaceTableProductTitle } from "@deskohub/workspace-domain/features/checkout/product-catalog.i18n";
import { getPublicOfferingAdvertisedPrice } from "@deskohub/workspace-domain/features/checkout/public-offerings";
import {
  getTableAdvertisedPriceReservation,
  getTableReservationProductIdentity,
} from "@deskohub/workspace-domain/features/reservation/table-reservation";
import { getTableReservationInterval } from "@deskohub/workspace-domain/features/reservation/table-reservation-time";
import { getTableFollowingHourAmount } from "@deskohub/workspace-domain/features/team-table/team-table-hourly-price";
import { Effect } from "effect";
import { workspaceStatementConcurrency } from "../../../db/database.service";
import { CheckoutPricingService } from "../../checkout/backend/checkout/checkout-pricing.service";
import { loadAdvisoryTeamTableSeatCapacities } from "./team-table-advisory-capacity";
import { TeamTableReleaseGate } from "./team-table-release-gate";

/**
 * One one-hour advertised price per configured table size. A size whose sale
 * can't be checked keeps its regular price, as on the website; the discount
 * service logs the failed source.
 */
export const loadTeamTableOfferings = Effect.fn("teamTable.loadOfferings")(
  function* ({
    advertisedOn,
    locale,
  }: {
    readonly advertisedOn: Temporal.PlainDate;
    readonly locale: Locale;
  }) {
    if (!(yield* TeamTableReleaseGate.isOpen)) return [];

    const interval = yield* Effect.fromNullishOr(
      getTableReservationInterval(advertisedOn.toString(), "09:00", "10:00")
    );
    const sizes = yield* loadAdvisoryTeamTableSeatCapacities;
    const pricing = yield* CheckoutPricingService;
    const concurrency = yield* workspaceStatementConcurrency;
    const name = getWorkspaceTableProductTitle(locale);

    return yield* Effect.forEach(
      sizes,
      (seats) => {
        const reservation = { kind: "table", seats, ...interval } as const;
        return pricing
          .quoteAdvertisement({
            reservation: getTableAdvertisedPriceReservation(reservation),
            locale,
          })
          .pipe(
            Effect.map(({ quote: { payment } }) => ({
              product: getTableReservationProductIdentity(reservation),
              name,
              price: payment.undiscountedPrice,
              advertisedPrice: getPublicOfferingAdvertisedPrice(payment),
              followingHourPrice: getTableFollowingHourAmount(seats),
            }))
          );
      },
      { concurrency }
    );
  }
);
