import { describe, expect, test } from "bun:test";
import { getCoworkDateAdvertisedPriceRequests } from "@deskohub/workspace-domain/features/reservation/cowork-advertised-price";
import { getMeetingRoomDurationAdvertisedPriceRequests } from "@deskohub/workspace-domain/features/reservation/meeting-room-advertised-price";
import { getOfficeOfferAdvertisedPriceRequest } from "@deskohub/workspace-domain/features/reservation/office-advertised-price";
import {
  getCoworkPageOfferings,
  getMeetingRoomPageOfferings,
  getOfficePageOfferings,
} from "@deskohub/workspace-domain/features/reservation/reservation-page-offerings";
import { Schema } from "effect";
import { workspaceMeetingRoomProductsByDurationKey } from "@/features/checkout/meeting-room-product-catalog";
import {
  getWorkspaceOfficeAccessPrice,
  getWorkspaceOfficePrice,
  getWorkspaceOfficeSeatPrice,
  getWorkspaceProductByTier,
  getWorkspaceProductCoffeeLinePriceForTier,
  workspaceProductWorkstationAddonPrice,
} from "@/features/checkout/product-catalog";
import { canonicalPromotionCodeSchema } from "@/features/discounts/contracts";
import { currencyCZK } from "@/shared/money/currencies";
import {
  advertiseCowork,
  advertiseMeetingRoom,
  advertiseOffice,
} from "./advertised-price.test-utils";
import { getCurrentWorkspaceDate } from "./reservation-date";

const date = "2099-07-30";

describe("getCoworkPageOfferings", () => {
  test("advertises each tier at the price its card shows, beside the catalog price", () => {
    const [openSpace, reservedDesk] = getCoworkPageOfferings({
      advertisedPrices: getCoworkDateAdvertisedPriceRequests({
        date,
        locale: "en-US",
      }).map((request) => advertiseCowork(request)),
      coffee: false,
      date,
      locale: "en-US",
    });

    expect(openSpace?.price).toEqual(
      getWorkspaceProductByTier("open-space").price
    );
    expect(openSpace?.advertisedPrice).toEqual({
      price: currencyCZK(14_500),
      discount: currencyCZK(14_500),
    });
    expect(reservedDesk?.advertisedPrice).toEqual({
      price: getWorkspaceProductByTier("reserved-desk").price,
      discount: currencyCZK(0),
    });
    expect(
      openSpace?.kind === "cowork" &&
        openSpace.addOns.find(({ id }) => id === "coffee")?.price
    ).toEqual(getWorkspaceProductCoffeeLinePriceForTier("open-space"));
    expect(
      reservedDesk?.kind === "cowork" &&
        reservedDesk.addOns.find(({ id }) => id === "workstation")?.price
    ).toEqual(workspaceProductWorkstationAddonPrice);
  });

  test("keeps catalog prices the page could not preload", () => {
    const offerings = getCoworkPageOfferings({
      advertisedPrices: [],
      coffee: false,
      date,
      locale: "en-US",
    });

    expect(offerings.map(({ price }) => price)).toEqual([
      getWorkspaceProductByTier("open-space").price,
      getWorkspaceProductByTier("reserved-desk").price,
    ]);
    expect(offerings.map(({ advertisedPrice }) => advertisedPrice)).toEqual([
      undefined,
      undefined,
    ]);
  });

  test("ignores prices preloaded for another date", () => {
    const [openSpace] = getCoworkPageOfferings({
      advertisedPrices: getCoworkDateAdvertisedPriceRequests({
        date: "2099-07-31",
        locale: "en-US",
      }).map((request) => advertiseCowork(request)),
      coffee: false,
      date,
      locale: "en-US",
    });

    expect(openSpace?.advertisedPrice).toBeUndefined();
  });
});

describe("getMeetingRoomPageOfferings", () => {
  test("offers each duration at its preloaded price or the catalog price", () => {
    const startDateTime = `${date}T10:00`;
    const fourHours = getMeetingRoomDurationAdvertisedPriceRequests({
      locale: "en-US",
      startDateTime,
    }).find(
      ({ reservation: { details } }) =>
        details.duration.unit === "hour" && details.duration.amount === 4
    );
    if (!fourHours) throw new Error("Expected a four-hour request");
    const { price } = workspaceMeetingRoomProductsByDurationKey["hour:4"];
    const offerings = getMeetingRoomPageOfferings({
      advertisedPrices: [
        // The sale's booking window ends at Prague midnight starting 2 August.
        advertiseMeetingRoom(fourHours, {
          saleExpiresAt: "2099-08-01T22:00:00.000Z",
        }),
      ],
      locale: "en-US",
      startDateTime,
    });

    expect(offerings.map(({ price }) => price)).toEqual([
      workspaceMeetingRoomProductsByDurationKey["hour:1"].price,
      price,
      workspaceMeetingRoomProductsByDurationKey["day:1"].price,
    ]);
    expect(offerings.map(({ advertisedPrice }) => advertisedPrice)).toEqual([
      undefined,
      {
        price: currencyCZK(49_000),
        discount: currencyCZK(49_000),
        saleLastDay: "2099-08-01",
      },
      undefined,
    ]);
  });
});

describe("getOfficePageOfferings", () => {
  // Prices only match requests inside the booking horizon.
  const date = getCurrentWorkspaceDate().toString();
  const smallestBooking = getOfficeOfferAdvertisedPriceRequest({
    date,
    locale: "en-US",
  });

  test("keeps the regular breakdown beside the price of one day with one seat", () => {
    const [office] = getOfficePageOfferings({
      advertisedPrices: [advertiseOffice(smallestBooking)],
      date,
      locale: "en-US",
      seatCapacity: 4,
    });
    const smallestPrice = getWorkspaceOfficePrice({ seats: 1, dayCount: 1 });

    expect(office).toMatchObject({
      kind: "office",
      price: getWorkspaceOfficeAccessPrice(1),
      seatPrice: getWorkspaceOfficeSeatPrice(1),
      startingPrice: smallestPrice,
      advertisedPrice: { price: smallestPrice, discount: currencyCZK(0) },
      maximumSeats: 4,
    });
  });

  test("advertises nothing from a larger or a submitted-code price", () => {
    const { reservation } = smallestBooking;
    const [office] = getOfficePageOfferings({
      advertisedPrices: [
        advertiseOffice({
          locale: "en-US",
          reservation: {
            ...reservation,
            details: { ...reservation.details, seats: 2 },
          },
        }),
        advertiseOffice({
          ...smallestBooking,
          submittedCode: Schema.decodeUnknownSync(canonicalPromotionCodeSchema)(
            "PRIVATE10"
          ),
        }),
      ],
      date,
      locale: "en-US",
      seatCapacity: 4,
    });

    expect(office?.advertisedPrice).toBeUndefined();
  });
});
