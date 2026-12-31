import { GoogleCalendarService } from "@deskohub/google-calendar";
import { DiscountProviderError } from "@deskohub/workspace-domain/features/discounts/discount-provider-error";
import type { StoredDiscountId } from "@deskohub/workspace-domain/features/discounts/persistence-contracts";
import { Effect, Option, Schema } from "effect";
import type { SalesCalendarId } from "../../shared/calendar-resource-config";
import {
  type CalendarSale,
  CalendarSaleSchema,
  normalizeCalendarSales,
} from "./calendar-sale";
import {
  type DiscountDefinition,
  DiscountDefinitionSchema,
} from "./discount-definition";
import { DiscountDefinitionRepository } from "./discount-definition.repository";
import { toDiscountDefinitionProviderError } from "./discount-definition-provider-error";
import { logDiscountFailure } from "./log-discount-failure";

export interface CalendarSalesSourceInput {
  readonly calendarId: SalesCalendarId;
  /** Workspace calendar date on which the booking is made. */
  readonly bookingDate: string;
}

export interface ResolvedCalendarSale {
  readonly sale: CalendarSale;
  readonly definition: DiscountDefinition;
}

export interface CalendarSalesSourceResult {
  readonly sales: readonly ResolvedCalendarSale[];
  readonly complete: boolean;
}

export const CalendarSalesSourceSchema = Schema.Struct({
  sales: Schema.Array(
    Schema.Struct({
      sale: CalendarSaleSchema,
      definition: DiscountDefinitionSchema,
    })
  ),
  complete: Schema.Boolean,
});

export const CalendarSalesSchema = Schema.Struct({
  sales: Schema.Array(CalendarSaleSchema),
  complete: Schema.Boolean,
});

export const CalendarDefinitionsSchema = Schema.Struct({
  definitions: Schema.Array(DiscountDefinitionSchema),
  complete: Schema.Boolean,
});

/** A stable key even when Google changes the order or number of occurrences. */
export const calendarDiscountIds = (sales: readonly CalendarSale[]) =>
  [...new Set(sales.map(({ discountId }) => discountId))].sort();

export const loadCalendarDefinitions = Effect.fn(
  "CalendarDiscountSource.loadDefinitions"
)(function* (ids: readonly StoredDiscountId[]) {
  const repository = yield* DiscountDefinitionRepository;
  const results = yield* Effect.forEach(ids, (discountId) =>
    repository.loadById({ discountId }).pipe(
      Effect.mapError(toDiscountDefinitionProviderError),
      Effect.map(Option.some),
      Effect.catch((cause) =>
        logDiscountFailure({
          cause,
          reason: cause.reason,
          operation: "load_definition",
          provider: "calendar",
        }).pipe(Effect.as(Option.none<DiscountDefinition>()))
      )
    )
  );
  const definitions = results.flatMap(Option.toArray);
  return { definitions, complete: definitions.length === ids.length };
});

export const loadCalendarSales = Effect.fn("CalendarDiscountSource.loadSales")(
  function* (input: CalendarSalesSourceInput) {
    const calendar = yield* GoogleCalendarService;
    const events = yield* calendar
      .listEvents({
        calendarId: input.calendarId,
        from: input.bookingDate,
        to: input.bookingDate,
      })
      .pipe(
        Effect.mapError(
          DiscountProviderError.fromCause({
            reason: "provider_failure",
            message: "Google Calendar sales could not be loaded.",
          })
        )
      );
    const normalization = yield* normalizeCalendarSales({
      calendarId: input.calendarId,
      events,
      bookingDate: input.bookingDate,
    });
    return { sales: normalization.sales, complete: !normalization.hasFailures };
  }
);

export const resolveCalendarSales = (
  calendar: typeof CalendarSalesSchema.Type,
  source: typeof CalendarDefinitionsSchema.Type
): CalendarSalesSourceResult => {
  const byId = new Map(
    source.definitions.map((definition) => [definition.id, definition])
  );
  const sales = calendar.sales.flatMap((sale) => {
    const definition = byId.get(sale.discountId);
    return definition ? [{ sale, definition }] : [];
  });
  return {
    sales,
    complete:
      calendar.complete &&
      source.complete &&
      sales.length === calendar.sales.length,
  };
};

/** Live reads for affirmation and for websites using the original RPC. */
export const loadCalendarSalesSource = Effect.fn("CalendarDiscountSource.load")(
  function* (input: CalendarSalesSourceInput) {
    const calendar = yield* loadCalendarSales(input);
    const definitions = yield* loadCalendarDefinitions(
      calendarDiscountIds(calendar.sales)
    );
    return resolveCalendarSales(calendar, definitions);
  }
);
