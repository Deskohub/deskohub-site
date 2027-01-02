import "server-only";

import {
  getPublicCatalogOfferings,
  type PublicPriceListOffering,
} from "@deskohub/workspace-domain/features/checkout/public-offerings";
import { Effect, Layer, Option } from "effect";
import { cacheTag } from "next/cache";
import { CheckoutPricingService } from "@/features/checkout/backend/checkout/checkout-pricing.service";
import { loadPublicPriceList } from "@/features/checkout/backend/checkout/public-offerings";
import { calendarDiscountSourceTag } from "@/features/discounts/calendar-discount-source.server";
import { WorkspaceFeatureFlagService } from "@/features/feature-flags/backend";
import type { Locale } from "@/features/i18n";
import { OfficeReleaseGate } from "@/features/office/backend/office-release-gate";
import { ReferralReleaseGate } from "@/features/referrals/referral-release-gate";
import { SharedAvailabilityInventoryLive } from "@/features/reservation/backend/availability-inventory-cache.server";
import { TeamTableReleaseGate } from "@/features/team-table/backend/team-table-release-gate";
import { readSharedSnapshot } from "@/shared/backend/shared-snapshot";
import { runWorkspaceEffectOrElse } from "@/shared/backend/workspace-effect";
import { currentPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
import { remoteReservationReads } from "@/shared/rpc/reservation-reads-backend";
import { ReservationReadsBackendLive } from "@/shared/rpc/reservation-reads-transport.server";
import { activeScopedPreviewRequest } from "@/shared/rpc/workspace-backend-preview.server";
import {
  loadTeamTablePriceList,
  type TeamTablePriceList,
} from "./team-table-price-list.server";

export type PriceList = {
  readonly catalog: {
    readonly offerings: ReadonlyArray<PublicPriceListOffering>;
    readonly complete: boolean;
  };
  readonly tables: TeamTablePriceList;
};

// An inventory failure shortens the snapshot's lifetime without invalidating
// the unrelated desk and room offers it contains.
const completePriceList = ({ catalog, tables }: PriceList) =>
  catalog.complete && tables.complete;

/** The price list every visitor gets, and whether a visitor's may differ. */
export type SharedPriceList = PriceList & {
  /** A gate that's closed in the shared list may open for the visitor. */
  readonly variesByVisitor: boolean;
};

/**
 * The gates the shared list reads, each with its value when it is the same
 * for every visitor. A gate decided per visitor stays closed here.
 */
const decideSharedReleases = Effect.gen(function* () {
  const featureFlags = yield* WorkspaceFeatureFlagService;
  const [office, teamTable, calendarSales, customerDiscounts, discountCodes] =
    yield* Effect.all([
      featureFlags.constantValue("office_page"),
      featureFlags.constantValue("team_table_page"),
      featureFlags.constantValue("calendar_sales"),
      featureFlags.constantValue("customer_discounts"),
      featureFlags.constantValue("discount_codes"),
    ]);
  const decided = (gate: Option.Option<boolean>) =>
    Option.getOrElse(gate, () => false);

  return {
    officeOpen: decided(office),
    teamTableOpen: decided(teamTable),
    discountReleaseGates: {
      calendarSales: decided(calendarSales),
      customerDiscounts: decided(customerDiscounts),
      discountCodes: decided(discountCodes),
    },
    variesByVisitor: [
      office,
      teamTable,
      calendarSales,
      customerDiscounts,
      discountCodes,
    ].some(Option.isNone),
  };
}).pipe(Effect.provide(WorkspaceFeatureFlagService.Default));

// Referral discounts belong to a signed-in customer, never to an anonymous
// advertised price.
const withoutReferrals = Layer.provideMerge(
  ReferralReleaseGate.fromDecision(false)
);

const loadPriceList = (locale: Locale) =>
  Effect.all(
    {
      catalog: loadPublicPriceList(locale),
      tables: loadTeamTablePriceList(locale),
    },
    { concurrency: "unbounded" }
  ).pipe(
    Effect.map(({ catalog, tables }) => ({
      catalog: { offerings: catalog.offerings, complete: catalog.complete },
      tables,
    })),
    Effect.provide(SharedAvailabilityInventoryLive)
  );

const catalogFallback = (locale: Locale): PriceList => ({
  catalog: {
    offerings: getPublicCatalogOfferings({ locale }),
    complete: false,
  },
  tables: { prices: [], complete: false },
});

const loadSharedOfferings = Effect.fn("pricing.loadSharedOfferings")(function* (
  locale: Locale
) {
  const { officeOpen, teamTableOpen, discountReleaseGates, variesByVisitor } =
    yield* decideSharedReleases;
  const priceList = yield* loadPriceList(locale).pipe(
    Effect.provide(
      Layer.mergeAll(
        CheckoutPricingService.withDiscountReleaseGates(
          discountReleaseGates
        ).pipe(withoutReferrals),
        OfficeReleaseGate.fromDecision(officeOpen),
        TeamTableReleaseGate.fromDecision(teamTableOpen)
      )
    )
  );
  return {
    ...priceList,
    variesByVisitor,
  } satisfies SharedPriceList;
});

/** The list when no price could be read, which leaves every gate unknown. */
const sharedFallback = (locale: Locale): SharedPriceList => ({
  ...catalogFallback(locale),
  variesByVisitor: true,
});

/** Lets a changed Calendar discount expire a list a remote backend priced. */
const tagRemotePriceList = Effect.fnUntraced(function* (priceList: PriceList) {
  if (!completePriceList(priceList)) return;
  const remote = yield* remoteReservationReads.pipe(Effect.option);
  if (Option.exists(remote, Option.isSome)) {
    yield* Effect.sync(() => cacheTag(calendarDiscountSourceTag));
  }
});

type PriceListPhase = "shell" | "retry";

/**
 * The ordinary website's shared entry. The shell needs five minutes of stale
 * and expire time, even on failure. Its one-second revalidation still serves
 * the incomplete list once before refreshing it. PublicPrices then retries
 * under a separate cache key after connection(). Always expire that retry so
 * an older recovered sale cannot return on the next outage.
 */
async function loadCachedPriceList(
  locale: Locale,
  phase: PriceListPhase
): Promise<SharedPriceList> {
  "use cache";

  const fallbackLife =
    phase === "shell"
      ? { stale: 300, revalidate: 1, expire: 300 }
      : { expire: 0 };

  return await readSharedSnapshot(
    "pricing.shared-price-list.load",
    loadSharedOfferings(locale).pipe(
      Effect.tap(tagRemotePriceList),
      Effect.provide(ReservationReadsBackendLive)
    ),
    {
      complete: { lifetime: phase === "shell" ? "minutes" : { expire: 0 } },
      incomplete: {
        when: (priceList) => !completePriceList(priceList),
        lifetime: fallbackLife,
      },
      failure: {
        failureCode: "pricing.shared_price_list.load_failed",
        fallback: () => sharedFallback(locale),
        lifetime: fallbackLife,
      },
    }
  );
}

/**
 * Fails an installed preview request that has already closed before any
 * pricing service starts. Ordinary requests load as usual.
 */
const withOpenPreviewRequest = <A, E>(load: Effect.Effect<A, E>) =>
  activeScopedPreviewRequest().pipe(Effect.andThen(load));

/**
 * Every bookable product at its advertised price, read without the request
 * so the page prerenders it: agents that read only the visible static HTML
 * find every price. Advertised prices read only the anonymous Calendar
 * sales. Team Table reads configured capacities from the shared inventory.
 *
 * An installed preview request reads its own API every time. Next.js runs a
 * `"use cache"` function outside the caller's async context, where the
 * request's deployment is unknown, so the choice is made before entering it.
 */
export async function loadSharedPriceList(
  locale: Locale,
  phase: PriceListPhase = "shell"
): Promise<SharedPriceList> {
  if (currentPreviewFrontendRequest() === undefined) {
    return await loadCachedPriceList(locale, phase);
  }
  return await withOpenPreviewRequest(loadSharedOfferings(locale)).pipe(
    runWorkspaceEffectOrElse("pricing.shared-price-list.load", {
      failureCode: "pricing.shared_price_list.load_failed",
      orElse: () => sharedFallback(locale),
    })
  );
}

const VisitorPriceListLive = Layer.mergeAll(
  CheckoutPricingService.Live.pipe(withoutReferrals),
  OfficeReleaseGate.Live,
  TeamTableReleaseGate.Live
);

/**
 * The visitor's own price list, under the request's release gates. A runtime
 * that cannot start still renders the catalog prices, without the office,
 * whose release gate is then unknown.
 */
export const loadVisitorPriceList = (locale: Locale): Promise<PriceList> =>
  withOpenPreviewRequest(
    loadPriceList(locale).pipe(Effect.provide(VisitorPriceListLive))
  ).pipe(
    runWorkspaceEffectOrElse("pricing.price-list.load", {
      failureCode: "pricing.price_list.load_failed",
      orElse: () => catalogFallback(locale),
    })
  );
