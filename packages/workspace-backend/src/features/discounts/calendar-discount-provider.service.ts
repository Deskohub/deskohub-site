import { GoogleCalendarService } from "@deskohub/google-calendar";
import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import {
  getWorkspaceProductKey,
  type WorkspaceProductIdentity,
} from "@deskohub/workspace-domain/features/checkout/product-identity";
import type { Discount } from "@deskohub/workspace-domain/features/discounts/contracts";
import type { DiscountProviderError } from "@deskohub/workspace-domain/features/discounts/discount-provider-error";
import type { WorkspaceProductTarget } from "@deskohub/workspace-domain/features/discounts/product-target";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Cache, Context, Data, Duration, Effect, Exit, Layer } from "effect";
import { CalendarResourceConfig } from "../../shared/calendar-resource-config";
import {
  toCalendarDiscountCandidate,
  toEligibleCalendarCandidates,
} from "./calendar-discount-candidate";
import {
  type CalendarSalesSourceInput,
  type CalendarSalesSourceResult,
  loadCalendarSalesSource,
  type ResolvedCalendarSale,
} from "./calendar-discount-source";
import {
  getCalendarSaleBookingDate,
  isCalendarSaleBookableAt,
} from "./calendar-sale";
import { DiscountDefinitionRepository } from "./discount-definition.repository";
import type { DiscountCandidateResolution } from "./provider";

type CalendarDiscountProviderInput = {
  readonly bookedAt: Temporal.Instant;
  readonly lastServiceDate: string;
  readonly locale: SupportedLocale;
  readonly product: WorkspaceProductIdentity;
};

type ActiveSaleDiscoveryInput = { readonly locale: SupportedLocale };

type ActiveSale = {
  readonly discount: Discount;
  readonly products: readonly WorkspaceProductTarget[];
};

interface ActiveSaleDiscoveryResult {
  readonly activeSales: readonly ActiveSale[];
  readonly complete: boolean;
}

export interface ICalendarDiscountProvider {
  readonly discoverActiveSales: (
    input: ActiveSaleDiscoveryInput
  ) => Effect.Effect<ActiveSaleDiscoveryResult, DiscountProviderError>;
  readonly discover: (
    input: CalendarDiscountProviderInput
  ) => Effect.Effect<DiscountCandidateResolution, DiscountProviderError>;
  readonly revalidate: (
    input: CalendarDiscountProviderInput
  ) => Effect.Effect<DiscountCandidateResolution, DiscountProviderError>;
}

export class CalendarDiscountProvider extends Context.Service<
  CalendarDiscountProvider,
  ICalendarDiscountProvider
>()("@deskohub-workspace/discounts/CalendarDiscountProvider") {
  static Default = Layer.suspend(() => this.withDiscoverySource());

  static withDiscoverySource(
    loadRemoteCalendarSalesSource?: (
      input: CalendarSalesSourceInput
    ) => Effect.Effect<CalendarSalesSourceResult, DiscountProviderError>
  ) {
    return Layer.effect(
      CalendarDiscountProvider,
      Effect.gen(function* () {
        const calendar = yield* GoogleCalendarService;
        const discountDefinitions = yield* DiscountDefinitionRepository;
        const { salesCalendarId } = yield* CalendarResourceConfig;
        const loadDirectCalendarSalesSource = (
          input: CalendarSalesSourceInput
        ): Effect.Effect<CalendarSalesSourceResult, DiscountProviderError> =>
          loadCalendarSalesSource(input).pipe(
            Effect.provideService(GoogleCalendarService, calendar),
            Effect.provideService(
              DiscountDefinitionRepository,
              discountDefinitions
            )
          );
        const loadDiscoverySales =
          loadRemoteCalendarSalesSource ??
          (yield* Cache.makeWith(loadDirectCalendarSalesSource, {
            capacity: 512,
            timeToLive: (exit) =>
              Exit.isSuccess(exit) && exit.value.complete
                ? Duration.seconds(60)
                : Duration.zero,
          }).pipe(
            Effect.map(
              (cache) => (input: CalendarSalesSourceInput) =>
                Cache.get(cache, new CalendarSalesCacheKey(input))
            )
          ));

        const discover = Effect.fn("CalendarDiscountProvider.discover")(
          (input: CalendarDiscountProviderInput) =>
            Effect.succeed(input).pipe(
              Effect.let(
                "sourceInput",
                ({ bookedAt }) =>
                  ({
                    calendarId: salesCalendarId,
                    bookingDate: getCalendarSaleBookingDate(bookedAt),
                  }) satisfies CalendarSalesSourceInput
              ),
              Effect.bind("resolvedSales", ({ sourceInput }) =>
                loadDiscoverySales(sourceInput)
              ),
              Effect.let("sales", ({ resolvedSales }) => resolvedSales.sales),
              Effect.let("candidates", toEligibleCalendarCandidates),
              Effect.map(
                ({ candidates, resolvedSales }) =>
                  ({
                    candidates,
                    complete: resolvedSales.complete,
                  }) satisfies DiscountCandidateResolution
              )
            ),
          withProviderAnnotations("discover")
        );

        const discoverActiveSales = Effect.fn(
          "CalendarDiscountProvider.discoverActiveSales"
        )(
          (input: ActiveSaleDiscoveryInput) =>
            Effect.succeed(input).pipe(
              Effect.bind("at", () => currentInstant),
              Effect.let(
                "sourceInput",
                ({ at }) =>
                  ({
                    calendarId: salesCalendarId,
                    bookingDate: getCalendarSaleBookingDate(at),
                  }) satisfies CalendarSalesSourceInput
              ),
              Effect.bind("resolvedSales", ({ sourceInput }) =>
                loadDiscoverySales(sourceInput)
              ),
              Effect.let("sales", ({ resolvedSales }) => resolvedSales.sales),
              Effect.map(({ resolvedSales, ...activeSalesInput }) => ({
                activeSales: toActiveCalendarSales(activeSalesInput),
                complete: resolvedSales.complete,
              }))
            ),
          (effect) =>
            effect.pipe(
              Effect.annotateLogs({
                discountOperation: "discover_active_sales",
              })
            )
        );

        const revalidate = Effect.fn("CalendarDiscountProvider.revalidate")(
          (input: CalendarDiscountProviderInput) =>
            Effect.succeed(input).pipe(
              Effect.let(
                "sourceInput",
                ({ bookedAt }) =>
                  ({
                    calendarId: salesCalendarId,
                    bookingDate: getCalendarSaleBookingDate(bookedAt),
                  }) satisfies CalendarSalesSourceInput
              ),
              Effect.bind("resolvedSales", ({ sourceInput }) =>
                loadDirectCalendarSalesSource(sourceInput)
              ),
              Effect.let("sales", ({ resolvedSales }) => resolvedSales.sales),
              Effect.let("candidates", toEligibleCalendarCandidates),
              Effect.map(
                ({ candidates, resolvedSales }) =>
                  ({
                    candidates,
                    complete: resolvedSales.complete,
                  }) satisfies DiscountCandidateResolution
              )
            ),
          withProviderAnnotations("revalidate")
        );

        return {
          discoverActiveSales,
          discover,
          revalidate,
        } satisfies ICalendarDiscountProvider;
      })
    );
  }
}

class CalendarSalesCacheKey extends Data.Class<CalendarSalesSourceInput> {}

export const toActiveCalendarSales = (input: {
  readonly at: Temporal.Instant;
  readonly locale: ActiveSaleDiscoveryInput["locale"];
  readonly sales: readonly ResolvedCalendarSale[];
}): readonly ActiveSale[] =>
  input.sales
    .filter(({ sale }) => isCalendarSaleBookableAt(sale, input.at))
    .map((resolvedSale) => ({
      discount: toCalendarDiscountCandidate({
        locale: input.locale,
        resolvedSale,
      }).discount,
      products: resolvedSale.definition.products,
    }))
    .toSorted((left, right) =>
      left.discount.id.localeCompare(right.discount.id)
    );

const withProviderAnnotations =
  (operation: "discover" | "revalidate") =>
  <A, E>(effect: Effect.Effect<A, E>, input: CalendarDiscountProviderInput) =>
    effect.pipe(
      Effect.annotateLogs({
        discountOperation: operation,
        discountProductKind: input.product.kind,
        discountProductKey: getWorkspaceProductKey(input.product),
      })
    );
