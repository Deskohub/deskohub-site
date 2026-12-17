import { connection } from "next/server";
import { type ReactNode, Suspense } from "react";
import { PublicOfferingsStructuredData } from "@/features/checkout/components/public-offerings-structured-data";
import type { Locale } from "@/features/i18n";
import {
  loadSharedPriceList,
  type PriceList,
  type SharedPriceList,
} from "../backend/price-list.server";

type PriceSection = (prices: PriceList, shared: SharedPriceList) => ReactNode;

type PriceSource = {
  readonly locale: Locale;
  readonly priceList: SharedPriceList;
  readonly visitorPrices?: (locale: Locale) => Promise<PriceList>;
};

/**
 * Render confirmed prices in the initial HTML. A failed shell gets one
 * anonymous retry. Only the pricing page also reads visitor gates, keeping
 * their result separate from the public offers used for search.
 */
export function priceSections({
  locale,
  priceList,
  visitorPrices,
}: PriceSource) {
  // The desk and room sections straddle the independent pass catalog.
  // Both must show the same prices and share one request-time read.
  const read = async () => {
    await connection();
    const shared =
      priceList.catalog.complete && priceList.tables.complete
        ? priceList
        : await loadSharedPriceList(locale, "retry");
    const prices =
      shared.variesByVisitor && visitorPrices
        ? await visitorPrices(locale)
        : shared;
    return { shared, prices };
  };

  let current: ReturnType<typeof read> | undefined;
  const resolve = () => (current ??= read());

  return <Source extends keyof PriceList>(
    source: Source,
    section: (prices: PriceList[Source], shared: PriceList[Source]) => ReactNode
  ) => {
    const render: PriceSection = (prices, shared) =>
      section(prices[source], shared[source]);
    const shell = render(priceList, priceList);
    if (
      priceList[source].complete &&
      !(priceList.variesByVisitor && visitorPrices)
    ) {
      return shell;
    }
    return (
      <Suspense fallback={shell}>
        <RequestPrices resolve={resolve}>{render}</RequestPrices>
      </Suspense>
    );
  };
}

async function RequestPrices({
  resolve,
  children,
}: {
  readonly resolve: () => Promise<{
    readonly shared: SharedPriceList;
    readonly prices: PriceList;
  }>;
  readonly children: PriceSection;
}) {
  const { prices, shared } = await resolve();
  return children(prices, shared);
}

/** These landing pages only show the public catalog, never visitor or table rates. */
export function PublicPrices({
  locale,
  priceList,
  kind,
  children,
}: Omit<PriceSource, "visitorPrices"> & {
  readonly kind: "cowork" | "meeting-room";
  readonly children?: (
    offerings: PriceList["catalog"]["offerings"]
  ) => ReactNode;
}) {
  const renderPrices = priceSections({ locale, priceList });
  return renderPrices("catalog", (catalog) => {
    const offerings = catalog.offerings.filter((offer) => offer.kind === kind);
    return (
      <>
        {catalog.complete && (
          <PublicOfferingsStructuredData
            locale={locale}
            offerings={offerings}
          />
        )}
        {children?.(offerings)}
      </>
    );
  });
}
