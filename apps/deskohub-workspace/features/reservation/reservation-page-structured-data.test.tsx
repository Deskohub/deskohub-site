import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { describe, expect, mock, test } from "bun:test";
import { Effect, Layer, Schema } from "effect";
import { renderToStaticMarkup } from "react-dom/server";
import { buildAdvertisedPrice } from "@/features/checkout/backend/checkout/advertised-price.server";
import { CheckoutPricingService } from "@/features/checkout/backend/checkout/checkout-pricing.service";
import { loadPublicPriceList } from "@/features/checkout/backend/checkout/public-offerings";
import { getPublicOfferingsStructuredData } from "@/features/checkout/public-offerings-structured-data";
import { calendarSaleDiscountServiceLayer } from "@/features/discounts/calendar-sale.test-utils";
import {
  canonicalPromotionCodeSchema,
  discountIdSchema,
} from "@/features/discounts/contracts";
import { OfficeReleaseGate } from "@/features/office/backend/office-release-gate";
import { TeamTableOffersStructuredData } from "@/features/pricing/components/team-table-offers-structured-data";
import { getTeamTableOfferPrices } from "@/features/pricing/team-table-offer-prices";
import { recordReservationPagePreloads } from "@/features/reservation/backend/reservation-page-preloads.service.mock";
import { getCurrentWorkspaceDate } from "@/features/reservation/reservation-date";
import { TeamTableReleaseGate } from "@/features/team-table/backend/team-table-release-gate";
import { currencyCZK } from "@/shared/money/currencies";
import { TestSealedStateKeys } from "@/shared/testing/sealed-state-keys.test-utils";

mock.module("next/root-params", () => ({
  locale: () => Promise.resolve("en-US"),
}));
mock.module(
  "@/features/office/backend/office-reservation-capacity.server",
  () => ({ loadOfficeReservationSeatCapacity: () => Promise.resolve(5) })
);

const { coworkReservationPage } = await import(
  "@/features/cowork/components/cowork-reservation-page"
);
const { meetingRoomReservationPage } = await import(
  "@/features/meeting-room/components/meeting-room-reservation-page"
);
const { officeReservationPage } = await import(
  "@/features/office/components/office-reservation-page"
);
const { tableReservationPage } = await import(
  "@/features/team-table/components/table-reservation-page"
);

const locale = "en-US";
const today = getCurrentWorkspaceDate();
const saleLastDay = today.add({ days: 7 });
const submittedCode = Schema.decodeUnknownSync(canonicalPromotionCodeSchema)(
  "PRIVATE10"
);
const signedOut = { status: "signed-out" } as const;

type Sale = Pick<
  Parameters<typeof calendarSaleDiscountServiceLayer>[0],
  "adjustment"
>;

/** Live pricing over a Calendar sale, where any submitted code takes CZK 100 off. */
const pricingLayer = (calendarId: string, sale: Sale | undefined) =>
  Layer.mergeAll(
    CheckoutPricingService.Default.pipe(
      Layer.provide(
        calendarSaleDiscountServiceLayer({
          ...sale,
          calendarId,
          firstDay: today.subtract({ days: 3 }),
          // Without a sale, the last one ended yesterday.
          lastDay: sale ? saleLastDay : today.subtract({ days: 1 }),
          labels: { "en-US": "Sale", "cs-CZ": "Sleva" },
          products: [
            { kind: "cowork" },
            { kind: "meeting-room" },
            { kind: "office" },
            { kind: "table" },
          ],
          codeCandidates: [
            {
              discount: {
                id: Schema.decodeUnknownSync(discountIdSchema)("private-code"),
                label: "Private",
                adjustment: { kind: "fixed", amount: currencyCZK(10_000) },
              },
              provenance: {
                providerNamespace: "promotion-code",
                providerReference: "private-code",
              },
            },
          ],
        })
      )
    ),
    OfficeReleaseGate.fromDecision(true),
    TeamTableReleaseGate.fromDecision(true),
    TestSealedStateKeys
  );

type Offer = { readonly price: string; readonly priceValidUntil?: string };

const offerSummary = ({ price, priceValidUntil }: Offer) => ({
  price: Number(price),
  ...(priceValidUntil && { priceValidUntil }),
});

const offersOf = (
  offerings: Parameters<
    typeof getPublicOfferingsStructuredData
  >[0]["offerings"],
  kind: (typeof offerings)[number]["kind"]
) =>
  getPublicOfferingsStructuredData({
    locale,
    offerings: offerings.filter((offering) => offering.kind === kind),
  })["@graph"].map(({ offers }: { readonly offers: Offer }) =>
    offerSummary(offers)
  );

const tableOffersOf = ({
  initialAdvertisedPrices,
  pageData,
  today: date,
}: {
  readonly initialAdvertisedPrices: Parameters<
    typeof getTeamTableOfferPrices
  >[1];
  readonly pageData: ReadonlyArray<number> | null;
  readonly today: string;
}) => {
  const markup = renderToStaticMarkup(
    <TeamTableOffersStructuredData
      locale={locale}
      prices={getTeamTableOfferPrices(pageData ?? [], initialAdvertisedPrices, {
        date,
        locale,
      })}
    />
  );
  const { offers } = JSON.parse(
    markup.slice(markup.indexOf(">") + 1, markup.lastIndexOf("</script>"))
  );
  return offers.map(offerSummary);
};

const requireForm = <Form extends { readonly kind: "form" }>(
  content: Form | { readonly kind: "replaced" }
): Form => {
  if (content.kind === "replaced") throw new Error("Expected a booking form");
  return content;
};

const loadOffers = ({
  calendarId,
  code,
  sale,
}: {
  readonly calendarId: string;
  readonly code?: typeof submittedCode;
  readonly sale?: Sale;
}) => {
  const request = {
    checkoutAccount: signedOut,
    locale,
    ...(code && { submittedCode: code }),
  } as const;

  return Effect.gen(function* () {
    const pricing =
      yield* Effect.context<Layer.Success<ReturnType<typeof pricingLayer>>>();
    const preloads = recordReservationPagePreloads({
      advertisedPrices: (requests) =>
        Effect.forEach(requests, (priceRequest) =>
          buildAdvertisedPrice(priceRequest).pipe(
            Effect.map((advertisedPrice) => ({
              request: priceRequest,
              advertisedPrice,
            }))
          )
        ).pipe(Effect.provideContext(pricing), Effect.orDie),
    });
    const pages = yield* Effect.all({
      cowork: coworkReservationPage.loadContent({
        ...request,
        pageData: yield* Effect.promise(() => coworkPageData),
        searchParams: { date: today.toString() },
      }),
      meetingRoom: meetingRoomReservationPage.loadContent({
        ...request,
        pageData: undefined,
        searchParams: { startDateTime: `${today}T09:00` },
      }),
      // Three days with three seats: the offer must not depend on them.
      office: officeReservationPage.loadContent({
        ...request,
        pageData: 5,
        searchParams: { dayCount: "3", seats: "3" },
      }),
      table: tableReservationPage.loadContent({
        ...request,
        pageData: [2, 4],
        searchParams: { seats: "4" },
      }),
    }).pipe(Effect.provide(preloads.layer));
    const { offerings } = yield* loadPublicPriceList(locale);

    return {
      cowork: offersOf(requireForm(pages.cowork).offerings, "cowork"),
      meetingRoom: offersOf(
        requireForm(pages.meetingRoom).offerings,
        "meeting-room"
      ),
      office: offersOf(requireForm(pages.office).offerings, "office"),
      table: tableOffersOf(requireForm(pages.table).form),
      priceList: {
        cowork: offersOf(offerings, "cowork"),
        meetingRoom: offersOf(offerings, "meeting-room"),
        office: offersOf(offerings, "office"),
      },
    };
  }).pipe(Effect.provide(pricingLayer(calendarId, sale)), Effect.runPromise);
};

const coworkPageData = Promise.resolve({
  entryPackOffered: false,
  bookingPasses: { packs: [], claimedDates: [] },
  passPurchaseOffered: false,
  overnightStayOffered: false,
});

const until = { priceValidUntil: saleLastDay.toString() };

describe("the booking pages' structured data", () => {
  test.each([
    {
      name: "no sale",
      sale: undefined,
      office: { price: 845 },
      table: [{ price: 200 }, { price: 400 }],
    },
    {
      name: "a public percentage sale",
      sale: { adjustment: { kind: "percentage", basisPoints: 2000 } },
      office: { price: 676, ...until },
      table: [
        { price: 160, ...until },
        { price: 320, ...until },
      ],
    },
    {
      name: "a public fixed-amount sale",
      sale: { adjustment: { kind: "fixed", amount: currencyCZK(15_000) } },
      office: { price: 695, ...until },
      table: [
        { price: 50, ...until },
        { price: 250, ...until },
      ],
    },
  ] satisfies ReadonlyArray<{
    readonly name: string;
    readonly sale: Sale | undefined;
    readonly office: ReturnType<typeof offerSummary>;
    readonly table: ReadonlyArray<ReturnType<typeof offerSummary>>;
  }>)(
    "offers the price list's prices during $name, with or without a submitted code",
    async ({ name, sale, office, table }) => {
      const calendarId = name.replaceAll(" ", "-");
      const [plain, withCode] = await Promise.all([
        loadOffers({ calendarId: `${calendarId}-plain`, sale }),
        loadOffers({
          calendarId: `${calendarId}-code`,
          code: submittedCode,
          sale,
        }),
      ]);

      expect(plain.office).toEqual([office]);
      expect(plain.table).toEqual(table);
      expect({
        cowork: plain.cowork,
        meetingRoom: plain.meetingRoom,
        office: plain.office,
      }).toEqual(plain.priceList);
      expect(withCode).toEqual(plain);
    }
  );
});
