import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import type { WorkspaceProductIdentity } from "@deskohub/workspace-domain/features/checkout/product-identity";
import type {
  CanonicalPromotionCode,
  DiscountQuote,
} from "@deskohub/workspace-domain/features/discounts/contracts";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import { Effect, Layer, Option } from "effect";
import { CalendarResourceConfig } from "../../shared/calendar-resource-config";
import {
  ContainerCalendarResources,
  ContainerGoogleCalendar,
} from "../../shared/container-calendar";
import { appendDiscountCalculation, calculateDiscounts } from "./calculator";
import { toEligibleCalendarCandidates } from "./calendar-discount-candidate";
import { loadCalendarSalesSource } from "./calendar-discount-source";
import { getCalendarSaleBookingDate } from "./calendar-sale";
import { DiscountDefinitionRepository } from "./discount-definition.repository";
import { logDiscountFailure } from "./log-discount-failure";
import { PromotionCodeProvider } from "./promotion-code-provider.service";

export const CalendarDiscountReads = Layer.mergeAll(
  ContainerCalendarResources,
  ContainerGoogleCalendar,
  DiscountDefinitionRepository.Default
);

export const priceAdvertisement = Effect.fn("ReservationPricing.advertisement")(
  function* (input: {
    readonly product: WorkspaceProductIdentity;
    readonly discountableSubtotal: Money;
    readonly lastServiceDate: string;
    readonly calendarSales: boolean;
    readonly bookedAt: Temporal.Instant;
    readonly locale: SupportedLocale;
  }) {
    const source = input.calendarSales
      ? yield* Effect.flatMap(CalendarResourceConfig, ({ salesCalendarId }) =>
          loadCalendarSalesSource({
            calendarId: salesCalendarId,
            bookingDate: getCalendarSaleBookingDate(input.bookedAt),
          })
        ).pipe(
          Effect.tapError((cause) =>
            logDiscountFailure({
              cause,
              reason: cause.reason,
              provider: "calendar",
              operation: "discover_advertised_discounts",
            })
          ),
          Effect.provide(CalendarDiscountReads),
          Effect.orElseSucceed(() => ({ sales: [], complete: false }))
        )
      : { sales: [], complete: true };
    const { quote } = yield* calculateDiscounts({
      product: input.product,
      discountableSubtotal: input.discountableSubtotal,
      candidates: toEligibleCalendarCandidates({
        ...input,
        sales: source.sales,
      }),
    });
    return { quote, complete: source.complete };
  }
);

export const pricePromotionPreview = Effect.fn(
  "ReservationPricing.previewCode"
)(function* (input: {
  readonly baseQuote: DiscountQuote;
  readonly firstServiceDate: string;
  readonly submittedCode: CanonicalPromotionCode;
  readonly locale: SupportedLocale;
}) {
  if (input.baseQuote.discountedSubtotal.value <= 0) return null;
  const provider = yield* PromotionCodeProvider;
  const candidates = yield* provider
    .preview({
      ...input,
      product: input.baseQuote.product,
      discountableSubtotal: input.baseQuote.discountableSubtotal,
    })
    .pipe(
      Effect.catchTag("PromotionCodeUnavailableError", () => Effect.succeed([]))
    );
  const { quote, applications } = yield* appendDiscountCalculation({
    baseQuote: input.baseQuote,
    candidates,
  });
  const next = Option.fromNullishOr(applications[0]);
  return Option.match(next, {
    onNone: () => null,
    onSome: ({ application }) => ({ quote, application }),
  });
});
