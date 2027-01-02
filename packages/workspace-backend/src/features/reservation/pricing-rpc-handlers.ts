import {
  canonicalPromotionCodeSchema,
  discountQuoteCodec,
} from "@deskohub/workspace-domain/features/discounts/contracts";
import { storedDiscountIdSchema } from "@deskohub/workspace-domain/features/discounts/persistence-contracts";
import { instantFromIsoStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  Caller,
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
  })
);
