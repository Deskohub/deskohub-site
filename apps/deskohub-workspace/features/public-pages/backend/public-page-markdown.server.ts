import "server-only";

import { catchRecoverableCause } from "@deskohub/workspace-backend/shared/recoverable-cause";
import {
  getPublicCatalogOfferings,
  type PublicOffering,
  type PublicPriceListOffering,
} from "@deskohub/workspace-domain/features/checkout/public-offerings";
import { Effect, Layer, Ref } from "effect";
import { CheckoutPricingService } from "@/features/checkout/backend/checkout/checkout-pricing.service";
import { loadPublicPriceList } from "@/features/checkout/backend/checkout/public-offerings";
import { discoverActivePublicSales } from "@/features/discounts/active-public-sales.server";
import {
  DiscountReleaseGateService,
  type DiscountReleaseGates,
} from "@/features/discounts/discount-release-gate.service";
import type { Locale } from "@/features/i18n";
import type { LandingPageSaleBannerContent } from "@/features/landing-page/components/landing-page-sale-banner";
import { getLandingPageSaleBanner } from "@/features/landing-page/landing-page-sale-banner.server";
import { OfficeReleaseGate } from "@/features/office/backend/office-release-gate";
import { loadTeamTablePriceList } from "@/features/pricing/backend/team-table-price-list.server";
import type { TeamTablePrice } from "@/features/pricing/team-table-price";
import { ReferralReleaseGate } from "@/features/referrals/referral-release-gate";
import { SharedAvailabilityInventoryLive } from "@/features/reservation/backend/availability-inventory-cache.server";
import { tableReservationPath } from "@/features/reservation/routes";
import { TeamTableReleaseGate } from "@/features/team-table/backend/team-table-release-gate";
import { readSharedSnapshot } from "@/shared/backend/shared-snapshot";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import {
  type MarkdownBlocks,
  serializeMarkdown,
} from "@/shared/markdown/markdown";
import { moneyWithValue } from "@/shared/money/money";
import { currentPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
import { failPreviewBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  type PublicPageMarkdownSources,
  publicPageMarkdown,
} from "../public-page-markdown";
import type { PublicPagePathname } from "../public-pages";
import { PublishedPublicPagesService } from "./published-public-pages.service";

/**
 * The release decisions Markdown depends on. The request decides them, as
 * it decides them for the HTML pages, so a render reads no request and can
 * be shared.
 */
export interface PublicPageMarkdownReleases {
  /** The public pages production serves now. */
  readonly publishedPathnames: ReadonlyArray<PublicPagePathname>;
  readonly discountReleaseGates: DiscountReleaseGates;
  readonly passes?: PublicPageMarkdownSources["passes"];
  readonly unlimitedAutoRenewalEnabled?: boolean;
}

export const decidePublicPageMarkdownReleases = Effect.all({
  publishedPathnames: PublishedPublicPagesService.pipe(
    Effect.flatMap((published) => published.list),
    Effect.map((pages) => pages.map(({ pathname }) => pathname))
  ),
  discountReleaseGates: DiscountReleaseGateService.pipe(
    Effect.flatMap((gates) =>
      gates.evaluate({ operation: "discover_advertised_discounts" })
    ),
    Effect.provide(DiscountReleaseGateService.Live)
  ),
});

/** A source's answer, and whether the source answered completely. */
type Sourced<A> = {
  readonly value: A;
  readonly complete: boolean;
};

// The office page is published exactly while office reservations are open.
const officeDecision = (releases: PublicPageMarkdownReleases) =>
  OfficeReleaseGate.fromDecision(
    releases.publishedPathnames.includes("/reservation/office")
  );

const loadMarkdownTeamTablePrices = (
  locale: Locale,
  releases: PublicPageMarkdownReleases
): Effect.Effect<Sourced<ReadonlyArray<TeamTablePrice>>> =>
  releases.publishedPathnames.includes(tableReservationPath)
    ? loadTeamTablePriceList(locale).pipe(
        Effect.map(({ prices, complete }) => ({ value: prices, complete })),
        Effect.provide(
          Layer.mergeAll(
            CheckoutPricingService.withDiscountReleaseGates(
              releases.discountReleaseGates
            ).pipe(Layer.provideMerge(ReferralReleaseGate.fromDecision(false))),
            SharedAvailabilityInventoryLive,
            TeamTableReleaseGate.fromDecision(true)
          )
        ),
        catchRecoverableCause((cause) =>
          Effect.logWarning("Team Table prices are unavailable for Markdown", {
            cause,
          }).pipe(Effect.as({ value: [], complete: false }))
        )
      )
    : Effect.succeed({ value: [], complete: true });

/** An offering without a quote advertises its catalog price. */
const withCatalogAdvertisedPrice = (
  offering: PublicPriceListOffering
): PublicOffering => {
  if (offering.advertisedPrice) {
    return { ...offering, advertisedPrice: offering.advertisedPrice };
  }
  // The office advertises one day with one seat.
  const price =
    offering.kind === "office"
      ? moneyWithValue(
          offering.price.value + offering.seatPrice.value,
          offering.price
        )
      : offering.price;
  return {
    ...offering,
    advertisedPrice: { price, discount: moneyWithValue(0, price) },
  };
};

/**
 * The offerings at their advertised prices, as the reservation pages show
 * them. An offering whose quote fails keeps its catalog price, and the
 * catalog stands in when pricing cannot run. Markdown shows no seat
 * maximum, so it never reads the availability inventory.
 */
const loadMarkdownOfferings = (
  locale: Locale,
  releases: PublicPageMarkdownReleases
): Effect.Effect<Sourced<ReadonlyArray<PublicOffering>>> =>
  loadPublicPriceList(locale).pipe(
    Effect.map(({ offerings, complete }) => ({
      value: offerings.map(withCatalogAdvertisedPrice),
      complete,
    })),
    Effect.provide(
      Layer.mergeAll(
        // Referral discounts belong to a signed-in customer, never to an
        // anonymous advertised price.
        CheckoutPricingService.withDiscountReleaseGates(
          releases.discountReleaseGates
        ).pipe(Layer.provideMerge(ReferralReleaseGate.fromDecision(false))),
        officeDecision(releases)
      )
    ),
    Effect.catchCause((cause) =>
      Effect.logWarning(
        "Advertised prices are unavailable; Markdown shows catalog prices",
        { cause }
      ).pipe(
        Effect.as({
          value: getPublicCatalogOfferings({
            locale,
            ...(releases.publishedPathnames.includes("/reservation/office") && {
              office: {},
            }),
          }).map(withCatalogAdvertisedPrice),
          complete: false,
        })
      )
    )
  );

/**
 * The home page's sale banner, as the HTML page shows it. A failed sale
 * lookup leaves the banner out, as it does on the HTML page.
 */
const loadMarkdownSaleBanner = (
  locale: Locale,
  releases: PublicPageMarkdownReleases
): Effect.Effect<Sourced<LandingPageSaleBannerContent | undefined>> =>
  releases.discountReleaseGates.calendarSales
    ? discoverActivePublicSales({ locale }).pipe(
        Effect.flatMap(({ activeSales, complete }) =>
          getLandingPageSaleBanner({ activeSales, locale }).pipe(
            Effect.map((value) => ({ value, complete }))
          )
        ),
        Effect.provide(
          Layer.mergeAll(
            officeDecision(releases),
            TeamTableReleaseGate.fromDecision(
              releases.publishedPathnames.includes(tableReservationPath)
            )
          )
        ),
        Effect.orElseSucceed(() => ({ value: undefined, complete: false }))
      )
    : Effect.succeed({ value: undefined, complete: true });

/**
 * Runs `render` over the Markdown sources, each loaded once and only when
 * read. `complete` turns false when a source it read had to fall back, so the
 * result is not shared.
 */
export const renderFromMarkdownSources = <A>(
  locale: Locale,
  releases: PublicPageMarkdownReleases,
  render: (sources: PublicPageMarkdownSources) => Effect.Effect<A>
): Effect.Effect<Sourced<A>> =>
  Effect.gen(function* () {
    const complete = yield* Ref.make(true);
    const read = <B>(load: Effect.Effect<Sourced<B>>) =>
      Effect.cached(
        load.pipe(
          Effect.tap((sourced) =>
            sourced.complete ? Effect.void : Ref.set(complete, false)
          ),
          Effect.map(({ value }) => value)
        )
      );

    const value = yield* render({
      isPublished: (pathname) => releases.publishedPathnames.includes(pathname),
      offerings: yield* read(loadMarkdownOfferings(locale, releases)),
      teamTablePrices: yield* read(
        loadMarkdownTeamTablePrices(locale, releases)
      ),
      saleBanner: yield* read(loadMarkdownSaleBanner(locale, releases)),
      passes: releases.passes,
      unlimitedAutoRenewalEnabled: releases.unlimitedAutoRenewalEnabled,
    });
    return { value, complete: yield* Ref.get(complete) };
  });

/** A Markdown render, by the operation it is logged under. */
interface MarkdownRender {
  readonly operation: string;
  readonly render: Effect.Effect<Sourced<MarkdownBlocks>>;
}

/**
 * Serializes a `"use cache"` Markdown render and shares it like other public
 * content; a render whose sources had to fall back is not shared.
 */
export const readSharedMarkdown = async ({
  operation,
  render,
}: MarkdownRender): Promise<string> => {
  const { value } = await readSharedSnapshot(
    operation,
    render.pipe(
      Effect.map(({ value: blocks, complete }) => ({
        value: serializeMarkdown(blocks),
        complete,
      }))
    ),
    {
      boundary: "route",
      complete: { lifetime: "publicContent" },
      incomplete: {
        when: ({ complete }) => !complete,
        lifetime: { expire: 0 },
      },
    }
  );
  return value;
};

/**
 * Answers a request with `readShared`, the `"use cache"` read of the same
 * render. An installed PR preview renders for its own request instead: a
 * cached function runs without the request's scope, and its entry could
 * serve another installation. A scope that closed before or during the render
 * is refused, since the sources answer a lost backend with catalog prices.
 */
export const readMarkdownForRequest = (
  { operation, render }: MarkdownRender,
  readShared: () => Promise<string>
): Promise<string> => {
  const installed = currentPreviewFrontendRequest();
  if (installed === undefined) return readShared();

  const requireActive = Effect.suspend(() =>
    installed.isActive()
      ? Effect.void
      : failPreviewBackend({ reason: "authorization" })
  );
  return requireActive.pipe(
    Effect.andThen(render),
    Effect.tap(() => requireActive),
    Effect.map(({ value }) => serializeMarkdown(value)),
    runWorkspaceEffect(operation, { boundary: "route" })
  );
};

const publicPageRender = (
  locale: Locale,
  pathname: PublicPagePathname,
  releases: PublicPageMarkdownReleases
): MarkdownRender => ({
  operation: "publicPageMarkdown.render",
  render: renderFromMarkdownSources(locale, releases, (sources) =>
    publicPageMarkdown[pathname].render(locale, sources)
  ),
});

async function readSharedPublicPageMarkdown(
  locale: Locale,
  pathname: PublicPagePathname,
  releases: PublicPageMarkdownReleases
): Promise<string> {
  "use cache";

  return await readSharedMarkdown(publicPageRender(locale, pathname, releases));
}

/**
 * A public page's Markdown in `locale`. It reads no per-request data, so it
 * is shared like other public content, except on an installed PR preview; a
 * render whose sources had to fall back is not shared.
 */
export const renderPublicPageMarkdown = (
  locale: Locale,
  pathname: PublicPagePathname,
  releases: PublicPageMarkdownReleases
): Promise<string> =>
  readMarkdownForRequest(publicPageRender(locale, pathname, releases), () =>
    readSharedPublicPageMarkdown(locale, pathname, releases)
  );
