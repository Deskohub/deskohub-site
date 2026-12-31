import "@/shared/testing/workspace-test-env";
import "@/shared/polyfills/temporal";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import {
  DotyposCloudIdSchema,
  type DotyposTable,
  DotyposTableIdSchema,
} from "@deskohub/dotypos";
import { DotyposServiceMock } from "@deskohub/dotypos/backend/service.mock";
import { GoogleCalendarEventIdSchema } from "@deskohub/google-calendar";
import { GoogleCalendarServiceMock } from "@deskohub/google-calendar/backend/service.mock";
import { priceAdvertisement } from "@deskohub/workspace-backend/features/discounts/advertisement-pricing";
import { CalendarSalesSourceSchema } from "@deskohub/workspace-backend/features/discounts/calendar-discount-source";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  Caller,
  ReservationAvailabilityRpcs,
  ReservationAvailabilityUnavailable,
  ReservationPricingRpcs,
  ReservationPricingUnavailable,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Schema } from "effect";
import { RpcServer } from "effect/rpc";
import { DiscountDefinitionRepositoryMock } from "@/features/discounts/discount-definition.repository.mock";
import { storedDiscountIdSchema } from "@/features/discounts/persistence-contracts";
import type { Locale } from "@/features/i18n";
import { publicPages } from "@/features/public-pages/public-page-definitions";
import type { PublicPagePathname } from "@/features/public-pages/public-pages";
import { salesCalendarIdSchema } from "@/shared/backend/config/calendar-resource.config";
import { markdownPlainText } from "@/shared/markdown/markdown.test-utils";
import { makeGate } from "@/shared/rpc/preview-frontend-request.test-utils";
import { currentPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
import { own, sibling } from "@/shared/rpc/preview-frontend-session.test-utils";
import { previewCallerLayer } from "@/shared/rpc/preview-frontend-startup.test-utils";
import {
  publicApiPreviews,
  runInInstalledPreview,
  runInStalePreviewContinuation,
} from "@/shared/rpc/preview-public-inventory.test-utils";
import { recordNextCache } from "@/shared/testing/next-cache-recorder.test-utils";
import { rejectionOf } from "@/shared/testing/promise-outcome.test-utils";

// Outside a Next.js render there is no cache; record what a render shares.
const nextCache = recordNextCache();
mock.module("next/cache", () => nextCache.module);

const websiteTables = mock(() => Effect.die("unexpected website Dotypos read"));
mock.module("@/shared/backend/config/dotypos.config", () => ({
  WorkspaceDotyposLayer: DotyposServiceMock({
    getTables: () => Effect.suspend(websiteTables),
  }),
}));

// The Calendar source each site reads: a 20% sale named after the site whose
// request asks, or after the ordinary website outside an installed request.
const ordinarySite = "ordinary";
let saleNames: ReadonlyMap<string, string> = new Map();
let beforeSale: (site: string) => Promise<void> = () => Promise.resolve();
const saleReads: string[] = [];
const calendarSource = await import(
  "@/features/discounts/calendar-discount-source.server"
);
mock.module("@/features/discounts/calendar-discount-source.server", () => ({
  ...calendarSource,
  loadCalendarDiscountSource: async (bookingDate: string) => {
    const site =
      currentPreviewFrontendRequest()?.record.publicOrigin ?? ordinarySite;
    saleReads.push(site);
    await beforeSale(site);
    const name = saleNames.get(site);
    if (name === undefined) throw new Error("Calendar sales are unavailable");
    const discountId = storedDiscountIdSchema.make(
      "019bfe6e-8ef0-7def-8b16-55cfbc82edc2"
    );
    return calendarSource
      .loadCalendarSalesSource({
        calendarId: salesCalendarIdSchema.make("markdown-sales"),
        bookingDate,
      })
      .pipe(
        Effect.provide(
          Layer.mergeAll(
            GoogleCalendarServiceMock({
              listEvents: () =>
                Effect.succeed([
                  {
                    id: GoogleCalendarEventIdSchema.make("markdown-sale"),
                    summary: "Synthetic sale",
                    description: discountId,
                    start: { date: bookingDate },
                    end: {
                      date: Temporal.PlainDate.from(bookingDate)
                        .add({ days: 1 })
                        .toString(),
                    },
                  },
                ]),
            }),
            DiscountDefinitionRepositoryMock({
              loadById: () =>
                Effect.succeed({
                  id: discountId,
                  labels: { "en-US": name, "cs-CZ": `${name} (cs)` },
                  adjustment: { kind: "percentage", basisPoints: 2000 },
                  products: [{ kind: "cowork" }, { kind: "table" }],
                }),
            })
          )
        ),
        Effect.runPromise
      );
  },
}));

const { renderPublicPageMarkdown } = await import(
  "./public-page-markdown.server"
);
const { renderLlmsTxt } = await import("./llms-txt.server");

// The routes decide the releases; here every discount and the Team Table
// are released, and the office is not.
let teamTableOpen = true;
const releases = () => ({
  publishedPathnames: publicPages
    .map(({ pathname }) => pathname)
    .filter(
      (pathname) =>
        pathname !== "/reservation/office" &&
        (teamTableOpen || pathname !== "/reservation/table")
    ),
  discountReleaseGates: {
    calendarSales: true,
    customerDiscounts: true,
    discountCodes: true,
  },
});
const page = (locale: Locale, pathname: PublicPagePathname) =>
  renderPublicPageMarkdown(locale, pathname, releases());
const pricing = () => page("en-US", "/pricing");
const llmsTxt = () => renderLlmsTxt(releases(), "on");

const table = (seats: string): DotyposTable => ({
  id: DotyposTableIdSchema.make(seats),
  _cloudId: DotyposCloudIdSchema.make("synthetic-cloud"),
  name: seats,
  seats,
  enabled: true,
  display: true,
  tags: ["reservation:table", "cowork:open-space"],
});

const shared = { cacheLife: "publicContent" } as const;
const unshared = { cacheLife: { expire: 0 } } as const;
const denied = {
  _tag: "PreviewBackendUnavailable",
  reason: "authorization",
} as const;
const fourSeats = "CZK 320 (regular price CZK 400)";
const sixSeats = "CZK 480 (regular price CZK 600)";

// A site's own API: its tables, and prices for the sale the site passes on.
const PublicReads = ReservationAvailabilityRpcs.omit(
  "ReservationAvailability.query",
  "ReservationAvailability.meetingStartTimes",
  "ReservationAvailability.tableSlots",
  "ReservationAvailability.meetingDates",
  "ReservationAvailability.activeReservations",
  "ReservationAvailability.calendarLimitations",
  "ReservationAvailability.officeSeatCapacity",
  "ReservationAvailability.faqOccupancy"
).merge(
  ReservationPricingRpcs.omit(
    "ReservationPricing.advertisedPrices",
    "ReservationPricing.previewCode",
    "ReservationPricing.calendarSales",
    "ReservationPricing.calendarDefinitions",
    "ReservationPricing.calendarDiscounts"
  )
);
const openApi = publicApiPreviews();
const open = (site: {
  readonly target: PreviewProofTarget;
  /** Undefined while the API can't read them. */
  readonly tables: readonly DotyposTable[] | undefined;
  readonly onTables?: () => Promise<void>;
}) =>
  openApi(site.target, (path) =>
    RpcServer.layerHttp({
      group: PublicReads,
      path,
      protocol: "http",
      disableFatalDefects: true,
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          previewCallerLayer,
          PublicReads.toLayer({
            "ReservationAvailability.tables": () =>
              Effect.gen(function* () {
                if (site.onTables) yield* Effect.promise(site.onTables);
                return (
                  site.tables ??
                  (yield* new ReservationAvailabilityUnavailable())
                );
              }),
            "ReservationPricing.advertisement": Effect.fnUntraced(
              function* (input) {
                const { locale } = yield* Caller;
                const calendarSource = yield* Schema.decodeUnknownEffect(
                  Schema.NullOr(CalendarSalesSourceSchema)
                )(input.calendarSource);
                return yield* priceAdvertisement({
                  ...input,
                  calendarSource,
                  bookedAt: Temporal.Instant.from(input.bookedAt),
                  locale,
                });
              },
              Effect.mapError(() => new ReservationPricingUnavailable())
            ),
          }),
          WorkspaceRpcSerialization
        )
      )
    )
  );
const openPair = async (onTables?: () => Promise<void>) => {
  const a = await open({ target: own, tables: [table("4")], onTables });
  const b = await open({ target: sibling, tables: [table("6")], onTables });
  saleNames = new Map([
    [a.origin, "Alpha sale"],
    [b.origin, "Beta sale"],
    [ordinarySite, "Ordinary sale"],
  ]);
  return { a, b };
};

beforeEach(() => {
  teamTableOpen = true;
  beforeSale = () => Promise.resolve();
  saleReads.length = 0;
  websiteTables.mockClear();
  nextCache.clear();
});

describe.each([
  ["a page", pricing],
  ["llms.txt", llmsTxt],
] as const)("%s on an installed preview", (_name, get) => {
  test("answers interleaved requests from their own site without sharing them", async () => {
    // Neither API answers until both requests are inside their own render.
    const { a, b } = await openPair(makeGate());
    const [alpha, beta] = await Promise.all([
      runInInstalledPreview(a, "/", get),
      runInInstalledPreview(b, "/", get),
    ]);

    expect(markdownPlainText(alpha)).toContain(fourSeats);
    expect(markdownPlainText(alpha)).not.toContain(sixSeats);
    expect(markdownPlainText(beta)).toContain(sixSeats);
    expect(markdownPlainText(beta)).not.toContain(fourSeats);
    expect(new Set(saleReads)).toEqual(new Set([a.origin, b.origin]));
    expect(websiteTables).not.toHaveBeenCalled();
    expect(nextCache.calls).toEqual([]);
  });

  test("refuses a request that outlived its response", async () => {
    const { a } = await openPair();
    const refusal = await rejectionOf(
      runInStalePreviewContinuation(a, "/", get)
    );

    expect(refusal).toMatchObject(denied);
    expect(saleReads).toEqual([]);
    expect(websiteTables).not.toHaveBeenCalled();
    expect(nextCache.calls).toEqual([]);
  });

  test("refuses the render when the installation closes while it reads prices", async () => {
    const { a, b } = await openPair();
    beforeSale = (site) => (site === a.origin ? a.close() : Promise.resolve());
    const [closed, live] = await Promise.all([
      rejectionOf(runInInstalledPreview(a, "/", get)),
      runInInstalledPreview(b, "/", get),
    ]);

    expect(closed).toMatchObject(denied);
    expect(markdownPlainText(live)).toContain(sixSeats);
    expect(saleReads).not.toContain(ordinarySite);
    expect(websiteTables).not.toHaveBeenCalled();
    expect(nextCache.calls).toEqual([]);
  });

  test("keeps catalog prices and leaves the Team Table out while its own sources fail", async () => {
    const down = await open({ target: own, tables: undefined });
    saleNames = new Map([[ordinarySite, "Ordinary sale"]]);
    const body = await runInInstalledPreview(down, "/", get);

    expect(body).toContain("CZK");
    expect(body).not.toContain("(regular price CZK");
    expect(markdownPlainText(body)).not.toContain("CZK 400");
    expect(saleReads).not.toContain(ordinarySite);
    expect(websiteTables).not.toHaveBeenCalled();
    expect(nextCache.calls).toEqual([]);
  });

  test("shares only the ordinary render beside an installed one", async () => {
    teamTableOpen = false;
    const { a } = await openPair();
    await Promise.all([runInInstalledPreview(a, "/", get), get()]);
    expect(nextCache.calls).toEqual([shared]);

    saleNames = new Map([[a.origin, "Alpha sale"]]);
    nextCache.clear();
    const partial = await get();
    expect(partial).not.toContain("(regular price CZK");
    expect(nextCache.calls).toEqual([unshared]);
  });
});

test.each([
  ["en-US", ""],
  ["cs-CZ", " (cs)"],
] as const)(
  "names each site's own sale on its %s home page",
  async (locale, suffix) => {
    const { a, b } = await openPair();
    const home = () => page(locale, "/");
    const [alpha, beta, ordinary] = await Promise.all([
      runInInstalledPreview(a, "/", home),
      runInInstalledPreview(b, "/", home),
      home(),
    ]);

    expect(alpha).toContain(`Alpha sale${suffix}`);
    expect(beta).toContain(`Beta sale${suffix}`);
    expect(ordinary).toContain(`Ordinary sale${suffix}`);
    expect(alpha).not.toMatch(/Beta|Ordinary/);
    expect(beta).not.toMatch(/Alpha|Ordinary/);
    expect(ordinary).not.toMatch(/Alpha|Beta/);
    expect(nextCache.calls).toEqual([shared]);
  }
);

test("refuses a stale page before it reads any source", async () => {
  const { a } = await openPair();
  const home = () => page("en-US", "/");
  const contact = () => page("en-US", "/contact");

  expect(await runInInstalledPreview(a, "/", contact)).toStartWith("# ");
  for (const get of [home, contact]) {
    expect(
      await rejectionOf(runInStalePreviewContinuation(a, "/", get))
    ).toMatchObject(denied);
  }
  expect(saleReads).toEqual([]);
  expect(nextCache.calls).toEqual([]);
});
