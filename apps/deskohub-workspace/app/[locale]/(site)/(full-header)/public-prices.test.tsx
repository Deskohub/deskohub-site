import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { getPublicCatalogOfferings } from "@deskohub/workspace-domain/features/checkout/public-offerings";
import { prerender } from "react-dom/static";
import type { SharedPriceList } from "@/features/pricing/backend/price-list.server";
import { currencyCZK } from "@/shared/money/currencies";
import { formatMoney } from "@/shared/money/money";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";

const locale = "uk-UA";
const loadSharedPriceList =
  mock<
    typeof import("@/features/pricing/backend/price-list.server").loadSharedPriceList
  >();
const connection = mock(async () => {});
const nextServer = await import("next/server");
mock.module("next/server", () => ({ ...nextServer, connection }));
const requirePublishedPublicPage = mock(async () => {});

mock.module("server-only", () => ({}));
mock.module("next/root-params", () => ({ locale: async () => locale }));
mock.module("@/features/gallery/backend/load-venue-photos.server", () => ({
  loadVenuePhotos: async () => [],
}));
mock.module("@/features/feature-flags/backend/global-release.server", () => ({
  loadGlobalRelease: async () => "off",
}));
mock.module(
  "@/features/passes/backend/cowork-passes-release-gate.server",
  () => ({
    isCoworkPassesPageOpenAfterConnection: async () => false,
  })
);
mock.module("@/features/public-pages/backend/public-page-route.server", () => ({
  publicPageMetadata: () => async () => ({}),
  requirePublishedPublicPage,
}));
mock.module("@/features/pricing/backend/price-list.server", () => ({
  loadSharedPriceList,
}));

const { default: Coworking } = await import("./coworking/page");
const { default: MeetingRoom } = await import("./meeting-room/page");

beforeAll(registerWorkspaceComponentTestEnv);
afterAll(unregisterWorkspaceComponentTestEnv);
beforeEach(() => {
  connection.mockReset();
  connection.mockResolvedValue(undefined);
  loadSharedPriceList.mockReset();
  requirePublishedPublicPage.mockReset();
});

const renderPage = async (Page: typeof Coworking, signal?: AbortSignal) => {
  const { prelude } = await prerender(
    <html lang={locale}>
      <body>
        <Page />
      </body>
    </html>,
    {
      signal,
      onError(error) {
        if (!signal?.aborted || signal.reason !== error) throw error;
      },
    }
  );
  const document = new DOMParser().parseFromString(
    await new Response(prelude).text(),
    "text/html"
  );
  const offers = [
    ...document.querySelectorAll('script[type="application/ld+json"]'),
  ]
    .flatMap((script) => JSON.parse(script.textContent ?? "{}")["@graph"] ?? [])
    .map((service) => service.offers.price);
  for (const element of document.querySelectorAll("script")) element.remove();
  const text = document.body.textContent;
  for (const element of document.querySelectorAll("[hidden]")) element.remove();
  return { document, offers, text };
};

const catalog = getPublicCatalogOfferings({ locale });

const unavailable: SharedPriceList = {
  catalog: { offerings: catalog, complete: false },
  tables: { prices: [], complete: true },
  variesByVisitor: false,
};
const sale: SharedPriceList = {
  catalog: {
    offerings: catalog.map((offering) => ({
      ...offering,
      advertisedPrice: {
        price: currencyCZK((offering.price.value * 3) / 4),
        discount: currencyCZK(offering.price.value / 4),
      },
    })),
    complete: true,
  },
  tables: { prices: [], complete: true },
  variesByVisitor: false,
};

for (const [page, Page] of [
  ["coworking", Coworking],
  ["meeting-room", MeetingRoom],
] as const) {
  test(`${page} keeps confirmed prices in the shell when only Team Table inventory fails`, async () => {
    loadSharedPriceList.mockResolvedValue({
      ...sale,
      tables: { prices: [], complete: false },
    });
    const { offers } = await renderPage(Page);
    expect(offers).toEqual(
      page === "coworking" ? [217.5, 307.5] : [262.5, 735, 1365]
    );
    expect(connection).not.toHaveBeenCalled();
    expect(loadSharedPriceList.mock.calls).toEqual([[locale]]);
  });

  test(`${page} keeps its shell while waiting for a real request to retry a timeout`, async () => {
    loadSharedPriceList.mockResolvedValue(unavailable);
    connection.mockImplementation(() => new Promise(() => {}));
    const { document, offers } = await renderPage(
      Page,
      AbortSignal.timeout(100)
    );
    expect(document.querySelector("h1")).not.toBeNull();
    expect(offers).toEqual([]);
    expect(loadSharedPriceList.mock.calls).toEqual([[locale]]);
    expect(connection).toHaveBeenCalledTimes(1);
  });

  test(`${page} publishes no unconfirmed prices even when the retry fails`, async () => {
    loadSharedPriceList.mockResolvedValue(unavailable);
    const { offers } = await renderPage(Page);
    expect(offers).toEqual([]);
    expect(loadSharedPriceList.mock.calls).toEqual([
      [locale],
      [locale, "retry"],
    ]);
  });

  for (const retry of [true, false]) {
    test(`${page} renders the sale and its metadata ${retry ? "on the first recovered request" : "without waiting for a request"}`, async () => {
      if (retry) loadSharedPriceList.mockResolvedValueOnce(unavailable);
      loadSharedPriceList.mockResolvedValue(sale);
      const recovered = await renderPage(Page);
      expect(connection).toHaveBeenCalledTimes(retry ? 1 : 0);
      if (page === "coworking") {
        expect(recovered.offers).toEqual([217.5, 307.5]);
        const price = formatMoney(currencyCZK(21_750), locale);
        expect(recovered.text).toContain(price);
        if (!retry)
          expect(recovered.document.body.textContent).toContain(price);
      } else {
        expect(recovered.offers).toEqual([262.5, 735, 1365]);
        expect(requirePublishedPublicPage).toHaveBeenCalledWith(
          "/meeting-room"
        );
      }
    });
  }
}
