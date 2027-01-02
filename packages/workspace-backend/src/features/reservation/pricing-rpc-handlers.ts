import {
  type AdvertisedPrice,
  type AdvertisedPriceRequest,
  advertisedPriceRequestEquals,
  advertisedPriceRequestsSchema,
} from "@deskohub/workspace-domain/features/checkout/advertised-price";
import {
  encodeAdvertisedPricePart,
  priceAdvertisedRequests,
} from "@deskohub/workspace-domain/features/checkout/advertised-price-batch";
import {
  canonicalPromotionCodeSchema,
  discountQuoteCodec,
} from "@deskohub/workspace-domain/features/discounts/contracts";
import { storedDiscountIdSchema } from "@deskohub/workspace-domain/features/discounts/persistence-contracts";
import { instantFromIsoStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  Caller,
  RequireReservationPricingHost,
  type ReservationAdvertisement,
  ReservationPricingRpcs,
  ReservationPricingUnavailable,
  type ReservationPromotionPreview,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Schema } from "effect";
import { answerFailure } from "../../shared/answer-unavailable";
import { CalendarResourceConfig } from "../../shared/calendar-resource-config";
import {
  ContainerCalendarResources,
  ContainerGoogleCalendar,
} from "../../shared/container-calendar";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import { requireProvenHost } from "../../shared/workspace-host";
import { decideReleaseForCaller } from "../account/auth/caller-release";
import { buildAdvertisedPrice } from "../checkout/backend/checkout/advertised-price";
import { CheckoutPricingService } from "../checkout/backend/checkout/checkout-pricing.service";
import {
  checkoutDiscountService,
  checkoutReferralService,
} from "../checkout/checkout-discount-runtime";
import {
  type CheckoutRelease,
  decideCheckoutRelease,
} from "../checkout/checkout-release-decision";
import {
  CalendarDiscountReads,
  priceAdvertisement,
  pricePromotionPreview,
} from "../discounts/advertisement-pricing";
import {
  CalendarSalesSourceSchema,
  loadCalendarDefinitions,
  loadCalendarSales,
  loadCalendarSalesSource,
} from "../discounts/calendar-discount-source";
import { DiscountDefinitionRepository } from "../discounts/discount-definition.repository";
import { PromotionCodeRepository } from "../discounts/promotion-code.repository";
import { PromotionCodeProvider } from "../discounts/promotion-code-provider.service";
import { OfficeReleaseGate } from "../office/backend/office-release-gate";
import { ReferralRelease } from "../referrals/referral.service";
import { TeamTableReleaseGate } from "../team-table/backend/team-table-release-gate";

const promotionPreview = PromotionCodeProvider.withLabels(
  () => "Voucher",
  (product) => product.kind
).pipe(
  Layer.provide(
    Layer.merge(
      DiscountDefinitionRepository.Default,
      PromotionCodeRepository.Default
    )
  )
);

const orUnavailable = answerFailure(() => new ReservationPricingUnavailable());

/** The checkout's own pricing, without the services that take a payment. */
const advertisedPricing = (release: CheckoutRelease) =>
  CheckoutPricingService.Default.pipe(
    Layer.provide(checkoutDiscountService(release)),
    Layer.provide(checkoutReferralService),
    Layer.provide(
      Layer.succeed(ReferralRelease, Effect.succeed(release.referrals))
    ),
    Layer.provide(ContainerDotypos)
  );

const encodeOffer = Effect.fnUntraced(function* (offer: AdvertisedPrice) {
  return {
    kind: offer.kind,
    advertisedPriceToken: offer.advertisedPriceToken,
    quote: yield* encodeAdvertisedPricePart(offer.quote),
    summary: yield* encodeAdvertisedPricePart(offer.summary),
  };
});

/**
 * This API's own offer for each request, or null where it has none. Every
 * switch is decided once for the caller before any price is made.
 */
const offerAdvertisedPrices = Effect.fnUntraced(function* (
  requests: readonly AdvertisedPriceRequest[]
) {
  const release = yield* decideReleaseForCaller(decideCheckoutRelease);
  const priced = yield* priceAdvertisedRequests(
    requests,
    buildAdvertisedPrice
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        advertisedPricing(release),
        OfficeReleaseGate.fromDecision(release.office),
        TeamTableReleaseGate.fromDecision(release.teamTable),
        SealedStateKeys.Default
      )
    )
  );
  return yield* Effect.forEach(requests, (request) => {
    const offer = priced.find((price) =>
      advertisedPriceRequestEquals(price.request, request)
    );
    return offer ? encodeOffer(offer.advertisedPrice) : Effect.succeed(null);
  });
});

export const ReservationPricingRpcHandlers = ReservationPricingRpcs.toLayer(
  ReservationPricingRpcs.of({
    "ReservationPricing.advertisement": Effect.fnUntraced(function* (
      input: typeof ReservationAdvertisement.Type
    ) {
      const { locale } = yield* Caller;
      const bookedAt = yield* Schema.decodeEffect(instantFromIsoStringSchema)(
        input.bookedAt
      );
      const calendarSource = yield* Schema.decodeUnknownEffect(
        Schema.NullOr(CalendarSalesSourceSchema)
      )(input.calendarSource);
      return yield* priceAdvertisement({
        ...input,
        calendarSource,
        bookedAt,
        locale,
      });
    }, orUnavailable),
    "ReservationPricing.previewCode": Effect.fnUntraced(
      function* (input: typeof ReservationPromotionPreview.Type) {
        const { locale } = yield* Caller;
        const baseQuote = yield* Schema.decodeUnknownEffect(discountQuoteCodec)(
          input.baseQuote
        );
        const submittedCode = yield* Schema.decodeEffect(
          canonicalPromotionCodeSchema
        )(input.submittedCode);
        return yield* pricePromotionPreview({
          baseQuote,
          submittedCode,
          firstServiceDate: input.firstServiceDate,
          locale,
        });
      },
      (effect) => effect.pipe(Effect.provide(promotionPreview), orUnavailable)
    ),
    "ReservationPricing.calendarSales": ({ bookingDate }) =>
      Effect.flatMap(CalendarResourceConfig, ({ salesCalendarId }) =>
        loadCalendarSales({ calendarId: salesCalendarId, bookingDate })
      ).pipe(
        Effect.provide(
          Layer.merge(ContainerCalendarResources, ContainerGoogleCalendar)
        ),
        orUnavailable
      ),
    "ReservationPricing.calendarDefinitions": ({ ids }) =>
      Schema.decodeEffect(Schema.Array(storedDiscountIdSchema))(ids).pipe(
        Effect.flatMap(loadCalendarDefinitions),
        Effect.provide(DiscountDefinitionRepository.Default),
        orUnavailable
      ),
    "ReservationPricing.calendarDiscounts": ({ bookingDate }) =>
      Effect.flatMap(CalendarResourceConfig, ({ salesCalendarId }) =>
        loadCalendarSalesSource({
          calendarId: salesCalendarId,
          bookingDate,
        })
      ).pipe(Effect.provide(CalendarDiscountReads), orUnavailable),
    "ReservationPricing.advertisedPrices": ({ requests }) =>
      Schema.decodeUnknownEffect(advertisedPriceRequestsSchema, {
        onExcessProperty: "error",
      })(requests).pipe(Effect.flatMap(offerAdvertisedPrices), orUnavailable),
  })
).pipe(
  Layer.merge(
    Layer.effect(
      RequireReservationPricingHost,
      requireProvenHost(orUnavailable)
    )
  )
);
