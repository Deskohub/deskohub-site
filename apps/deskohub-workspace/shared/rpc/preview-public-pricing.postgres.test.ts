import { describe, expect, test } from "bun:test";
import * as booking from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import { Effect } from "effect";
import { markdownPlainText } from "@/shared/markdown/markdown.test-utils";
import { withInstalledCustomers } from "./preview-customer-pair.test-utils";
import { publicBookingSites } from "./preview-public-booking.test-utils";

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "Public prices on installed previews",
  () => {
    test("each website quotes only its own tables and Calendar sales", async () => {
      const releases = { team_table_page: true, calendar_sales: true };
      await withInstalledCustomers(
        publicBookingSites(booking),
        async ({ one, two, withFrontend }) => {
          const { loadInstalledPage } = await import(
            "./preview-checkout-page.test-utils"
          );
          const { loadSharedPriceList, loadVisitorPriceList } = await import(
            "@/features/pricing/backend/price-list.server"
          );
          const { discoverActivePublicSales } = await import(
            "@/features/discounts/active-public-sales.server"
          );
          const { getTableBaseAmount } = await import(
            "@/features/checkout/table-product-catalog"
          );
          const { GET: publicPage } = await import(
            "@/app/page-markdown/[locale]/[[...segments]]/route"
          );
          const { GET: llms } = await import("@/app/llms.txt/route");
          const visit = (site: typeof one, seats: number) =>
            withFrontend(site, ({ routes, origin }) =>
              Effect.gen(function* () {
                const guest = routes.web("");
                // Inventory, then a Calendar read and a quote for each of the
                // five catalog products and the one table size on this site.
                const pricingCalls = { concurrentReads: 1 + 2 * (5 + 1) };
                const listed = yield* loadInstalledPage(
                  guest,
                  "en-US",
                  () => loadSharedPriceList("en-US"),
                  pricingCalls
                );
                expect(listed.tables.complete).toBe(true);
                const rate = getTableBaseAmount(seats);
                expect(listed.tables.prices).toMatchObject([
                  { seats, base: rate, advertisedPrice: { price: rate } },
                ]);
                expect(listed.catalog.complete).toBe(true);
                expect(listed.catalog.offerings.length).toBeGreaterThan(0);
                const forVisitor = yield* loadInstalledPage(
                  guest,
                  "cs-CZ",
                  () => loadVisitorPriceList("cs-CZ"),
                  pricingCalls
                );
                expect(forVisitor.tables).toMatchObject({
                  complete: true,
                  prices: [
                    { seats, base: rate, advertisedPrice: { price: rate } },
                  ],
                });
                expect(forVisitor.catalog.complete).toBe(true);
                const active = yield* loadInstalledPage(guest, "en-US", () =>
                  Effect.runPromise(
                    discoverActivePublicSales({ locale: "en-US" })
                  )
                );
                expect(active).toEqual({ activeSales: [], complete: true });
                const markdown = yield* loadInstalledPage(
                  guest,
                  "en-US",
                  () =>
                    publicPage(
                      new Request(new URL("/en-US/pricing", origin), {
                        headers: { accept: "text/markdown" },
                      }),
                      {
                        params: Promise.resolve({
                          locale: "en-US",
                          segments: ["pricing"],
                        }),
                      }
                    ),
                  pricingCalls
                );
                const index = yield* loadInstalledPage(
                  guest,
                  "en-US",
                  () => llms(new Request(new URL("/llms.txt", origin))),
                  pricingCalls
                );
                for (const response of [markdown, index]) {
                  expect(response.status).toBe(200);
                  const text = markdownPlainText(
                    yield* Effect.promise(() => response.text())
                  );
                  expect(text).toContain(
                    `Table for ${seats} · CZK ${rate.value / 100}`
                  );
                  expect(text).not.toContain(
                    `Table for ${site === one ? 8 : 4} ·`
                  );
                }
              })
            );
          await visit(one, 4);
          await visit(two, 8);
        },
        { first: releases, second: releases, website: releases }
      );
    }, 120_000);
  }
);
