import "server-only";

import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Effect } from "effect";
import { connection } from "next/server";
import { loadGlobalRelease } from "@/features/feature-flags/backend/global-release.server";
import type { Locale } from "@/features/i18n";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { currentPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
import { CalendarDiscountProvider } from "./calendar-discount-provider.service";
import {
  loadCalendarDiscountSource,
  toActiveCalendarSales,
} from "./calendar-discount-source.server";
import { getCalendarSaleBookingDate } from "./calendar-sale";
import type { ActiveSale } from "./contracts";
import { DiscountReleaseGateService } from "./discount-release-gate.service";
import { DiscountProviderError } from "./errors";
import { logDiscountResolutionFailure } from "./resolution-logging";

/**
 * The sales the calendar runs now, for the visitor of the request. While
 * calendar sales are off for everyone, it answers none without the request;
 * otherwise it waits for the request, since the discount gates may ask
 * PostHog about the visitor and the calendar answers live.
 */
export const getActivePublicSales = Effect.fn("Discounts.getActivePublicSales")(
  (input: { readonly locale: Locale }) =>
    Effect.promise(() => loadGlobalRelease("calendar_sales")).pipe(
      Effect.flatMap(
        (release): Effect.Effect<readonly ActiveSale[]> =>
          release === "off"
            ? Effect.succeed([])
            : Effect.promise(() => connection()).pipe(
                Effect.andThen(loadVisitorActivePublicSales(input))
              )
      )
    )
);

const loadVisitorActivePublicSales = (input: { readonly locale: Locale }) =>
  DiscountReleaseGateService.pipe(
    Effect.flatMap((releaseGates) =>
      releaseGates.evaluate({ operation: "discover_active_sales" })
    ),
    Effect.flatMap(({ calendarSales }) =>
      calendarSales
        ? Effect.promise(() => loadActivePublicSales(input))
        : Effect.succeed([])
    ),
    Effect.provide(DiscountReleaseGateService.Live)
  );

function loadActivePublicSales(input: {
  readonly locale: Locale;
}): Promise<readonly ActiveSale[]> {
  return discoverActivePublicSales(input).pipe(
    Effect.map(({ activeSales }) => activeSales),
    Effect.orElseSucceed(() => []),
    runWorkspaceEffect("discounts.active-public-sales.load")
  );
}

const discoverInstalledActivePublicSales = Effect.fn(
  "Discounts.discoverInstalledActivePublicSales"
)(
  (input: { readonly locale: Locale }) =>
    Effect.succeed(input).pipe(
      Effect.bind("at", () => currentInstant),
      Effect.bind("resolvedSales", ({ at }) =>
        Effect.tryPromise({
          try: () => loadCalendarDiscountSource(getCalendarSaleBookingDate(at)),
          catch: DiscountProviderError.fromCause({
            reason: "provider_failure",
            message: "Remote Calendar sales could not be loaded.",
          }),
        })
      ),
      Effect.map(({ at, locale, resolvedSales }) => ({
        activeSales: toActiveCalendarSales({
          at,
          locale,
          sales: resolvedSales.sales,
        }),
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

const logActiveSaleFailure = (cause: DiscountProviderError) =>
  logDiscountResolutionFailure({
    cause,
    operation: "discover_active_sales",
    provider: "calendar",
  });

/**
 * The sales the calendar runs now, and whether it answered completely. It
 * reads no request, so it suits a cached render that decided the
 * `calendar_sales` gate beforehand. On an installed preview request it reads
 * through the paired calendar source without initializing website database or
 * Google Calendar configuration.
 */
export const discoverActivePublicSales = Effect.fn(
  "Discounts.discoverActivePublicSales"
)((input: { readonly locale: Locale }) =>
  Effect.suspend(() =>
    currentPreviewFrontendRequest() !== undefined
      ? discoverInstalledActivePublicSales(input).pipe(
          Effect.tapError(logActiveSaleFailure)
        )
      : CalendarDiscountProvider.pipe(
          Effect.flatMap((provider) => provider.discoverActiveSales(input)),
          Effect.tapError(logActiveSaleFailure),
          Effect.provide(CalendarDiscountProvider.Live)
        )
  )
);
