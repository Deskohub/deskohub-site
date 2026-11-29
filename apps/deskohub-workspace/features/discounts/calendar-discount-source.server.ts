import "server-only";

import { GoogleCalendarService } from "@deskohub/google-calendar";
import { workspaceCacheTags } from "@deskohub/workspace-rpc/cache-tags";
import { Effect, Layer, Option } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import {
  CalendarResourceConfig,
  type SalesCalendarId,
} from "@/shared/backend/config/calendar-resource.config";
import { WorkspaceGoogleCalendarLayer } from "@/shared/backend/config/google-calendar.config";
import { readSharedSnapshot } from "@/shared/backend/shared-snapshot";
import { type CalendarSale, normalizeCalendarSales } from "./calendar-sale";
import type { DiscountDefinition } from "./discount-definition";
import { DiscountDefinitionRepository } from "./discount-definition.repository";
import { toDiscountDefinitionProviderError } from "./discount-definition-provider-error";
import { DiscountProviderError } from "./errors";
import { logDiscountResolutionFailure } from "./resolution-logging";

export const calendarDiscountSourceTag = workspaceCacheTags.calendarDiscounts;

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
                logDiscountResolutionFailure({
                  cause,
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

const CalendarDiscountSourceLive = Layer.mergeAll(
  CalendarResourceConfig.Default,
  WorkspaceGoogleCalendarLayer,
  DiscountDefinitionRepository.Default.pipe(
    Layer.provide(WorkspaceDatabase.Default)
  )
);

export async function loadCalendarDiscountSource(
  bookingDate: string
): Promise<CalendarSalesSourceResult> {
  "use cache: remote";

  // A partial source or a failed load, including a runner that never
  // starts, is never shared, so the next request retries it.
  return await readSharedSnapshot(
    "discounts.calendar-source.load",
    Effect.gen(function* () {
      const { salesCalendarId } = yield* CalendarResourceConfig;
      return yield* loadCalendarSalesSource({
        calendarId: salesCalendarId,
        bookingDate,
      });
    }).pipe(Effect.provide(CalendarDiscountSourceLive)),
    {
      complete: {
        lifetime: "advertisedPricingSources",
        tags: [calendarDiscountSourceTag],
      },
      incomplete: {
        when: (source) => !source.complete,
        lifetime: { expire: 0 },
      },
    }
  );
}
