import {
  ReservationPricingRpcs,
  ReservationPricingUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { CalendarResourceConfig } from "../../shared/calendar-resource-config";
import {
  ContainerCalendarResources,
  ContainerGoogleCalendar,
} from "../../shared/container-calendar";
import { loadCalendarSalesSource } from "../discounts/calendar-discount-source";
import { DiscountDefinitionRepository } from "../discounts/discount-definition.repository";

const calendarDiscounts = Layer.mergeAll(
  ContainerCalendarResources,
  ContainerGoogleCalendar,
  DiscountDefinitionRepository.Default
);

export const ReservationPricingRpcHandlers = ReservationPricingRpcs.toLayer(
  ReservationPricingRpcs.of({
    "ReservationPricing.calendarDiscounts": ({ bookingDate }) =>
      Effect.flatMap(CalendarResourceConfig, ({ salesCalendarId }) =>
        loadCalendarSalesSource({
          calendarId: salesCalendarId,
          bookingDate,
        })
      ).pipe(
        Effect.provide(calendarDiscounts),
        Effect.mapError(() => new ReservationPricingUnavailable())
      ),
  })
);
