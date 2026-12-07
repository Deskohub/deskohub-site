import { GoogleCalendarService } from "@deskohub/google-calendar";
import { DiscountProviderError } from "@deskohub/workspace-domain/features/discounts/discount-provider-error";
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

const loadDiscountDefinitions = Effect.fn(
  "CalendarDiscountSource.loadDiscountDefinitions"
)((input: { readonly sales: readonly CalendarSale[] }) =>
  DiscountDefinitionRepository.pipe(
    Effect.flatMap((discountDefinitions) =>
      Effect.forEach(
        [...new Set(input.sales.map(({ discountId }) => discountId))],
        (discountId) =>
          discountDefinitions.loadById({ discountId }).pipe(
            Effect.mapError(toDiscountDefinitionProviderError),
            Effect.matchEffect({
              onFailure: (cause) =>
                logDiscountFailure({
                  cause,
                  reason: cause.reason,
                  operation: "load_definition",
                  provider: "calendar",
                }).pipe(
                  Effect.as({
                    definition: Option.none<DiscountDefinition>(),
                    failed: true,
                  })
                ),
              onSuccess: (definition) =>
                Effect.succeed({
                  definition: Option.some(definition),
                  failed: false,
                }),
            })
          )
      )
    ),
    Effect.map((results) => ({
      definitions: new Map(
        results
          .map(({ definition }) => definition)
          .filter(Option.isSome)
          .map(({ value }) => [value.id, value])
      ),
      hasFailures: results.some(({ failed }) => failed),
    }))
  )
);

export const loadCalendarSalesSource = Effect.fn("CalendarDiscountSource.load")(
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
    const definitionResolution = yield* loadDiscountDefinitions({
      sales: normalization.sales,
    });

    return {
      sales: normalization.sales.flatMap((sale) => {
        const definition = definitionResolution.definitions.get(
          sale.discountId
        );

        return definition ? [{ sale, definition }] : [];
      }),
      complete: !normalization.hasFailures && !definitionResolution.hasFailures,
    } satisfies CalendarSalesSourceResult;
  }
);
