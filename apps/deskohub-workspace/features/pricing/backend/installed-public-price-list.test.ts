import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { DotyposService, DotyposTableSchema } from "@deskohub/dotypos";
import { GoogleCalendarEventIdSchema } from "@deskohub/google-calendar";
import { priceAdvertisement } from "@deskohub/workspace-backend/features/discounts/advertisement-pricing";
import type { CalendarSalesSourceResult } from "@deskohub/workspace-backend/features/discounts/calendar-discount-source";
import { normalizeCalendarSales } from "@deskohub/workspace-backend/features/discounts/calendar-sale";
import { previewApiRoutes } from "@deskohub/workspace-cloud-run/preview-api-routes";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { storedDiscountIdSchema } from "@deskohub/workspace-domain/features/discounts/persistence-contracts";
import type { PostHogFeatureFlagKey } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import {
  ReservationAvailabilityRpcs,
  ReservationAvailabilityUnavailable,
  ReservationPricingRpcs,
  ReservationPricingUnavailable,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Redacted, Schema } from "effect";
import { HttpRouter } from "effect/http";
import { RpcServer } from "effect/rpc";
import { getTableBaseAmount } from "@/features/checkout/table-product-catalog";
import { calendarSaleDiscountServiceLayer } from "@/features/discounts/calendar-sale.test-utils";
import { classifiedConstancy } from "@/features/feature-flags/backend/feature-flag-constancy.test-utils";
import { getCurrentWorkspaceDate } from "@/features/reservation/reservation-date";
import { salesCalendarIdSchema } from "@/shared/backend/config/calendar-resource.config";
import {
  originOf,
  syntheticDatabaseUrl,
} from "@/shared/rpc/preview-cache-receiver.test-utils";
import {
  bootWorld,
  recordsFor,
} from "@/shared/rpc/preview-frontend-bootstrap.test-utils";
import { withPreviewFrontendSession } from "@/shared/rpc/preview-frontend-request.server";
import {
  conflictingAmbientConfig,
  makeGate,
  requestFixtures,
} from "@/shared/rpc/preview-frontend-request.test-utils";
import { currentPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
import { own, sibling } from "@/shared/rpc/preview-frontend-session.test-utils";
import {
  apiEnv,
  bindingFor,
  previewCallerLayer,
  previewPricingHostLayer,
} from "@/shared/rpc/preview-frontend-startup.test-utils";
import { remoteReservationReads } from "@/shared/rpc/reservation-reads-backend";
import { ReservationReadsBackendLive } from "@/shared/rpc/reservation-reads-transport.server";
import { recordNextCache } from "@/shared/testing/next-cache-recorder.test-utils";
import { availabilityTags } from "@/shared/utils/cache-tags";

// Only a `"use cache"` function may set a lifetime or a tag, so any call made
// for an installed request shows its prices reached a shared entry.
const nextCache = recordNextCache();
mock.module("next/cache", () => nextCache.module);

type Flags = Partial<Record<PostHogFeatureFlagKey, boolean>>;
let constantFlags: Flags = {};
const visitorFlags = new AsyncLocalStorage<Flags>();
mock.module(
  "@/features/feature-flags/backend/feature-flag-evaluation-mode.server",
  () => ({
    getGlobalWorkspaceFeatureFlagValues: () => Promise.resolve(undefined),
    getGlobalWorkspaceFeatureFlagValue: (key: PostHogFeatureFlagKey) =>
      Promise.resolve(constantFlags[key]),
    getWorkspaceFeatureFlagConstancy: (key: PostHogFeatureFlagKey) =>
      Promise.resolve(classifiedConstancy(constantFlags[key])),
  })
);
mock.module(
  "@/features/feature-flags/backend/request-flag-evaluation.server",
  () => ({
    makeRunEvaluations: () => undefined,
    evaluateRequestFlags: () => Effect.sync(() => visitorFlags.getStore()),
    isFlagEnabled: (flags: Flags | undefined, key: PostHogFeatureFlagKey) =>
      Effect.succeed(flags?.[key] ?? false),
  })
);

const teamTable = (seats: number) =>
  Schema.decodeSync(DotyposTableSchema)({
    _cloudId: "synthetic-cloud",
    id: `synthetic-table-${seats}`,
    name: "Synthetic table",
    display: true,
    enabled: true,
    seats: String(seats),
    tags: ["reservation:table", "cowork:open-space"],
  });

// The ordinary website's providers: a 20% sale and one eight-seat table.
const localTables = mock(() => Effect.succeed([teamTable(8)]));
mock.module("@/shared/backend/config/dotypos.config", () => ({
  WorkspaceDotyposLayer: Layer.mock(DotyposService, {
    getTables: localTables,
  }),
}));
const localSales = mock();
const pricing = await import(
  "@/features/checkout/backend/checkout/checkout-pricing.service"
);
const localPricing = () =>
  pricing.CheckoutPricingService.Default.pipe(
    Layer.provide(
      calendarSaleDiscountServiceLayer({
        calendarId: "ordinary-price-list",
        firstDay: getCurrentWorkspaceDate(),
        lastDay: getCurrentWorkspaceDate(),
        labels: { "en-US": "Ordinary sale", "cs-CZ": "Sleva" },
        products: [{ kind: "cowork" }, { kind: "office" }, { kind: "table" }],
        listEvents: (events) =>
          Effect.sync(() => {
            localSales();
            return events;
          }),
      })
    )
  );
class TestCheckoutPricingService extends pricing.CheckoutPricingService {
  static override Live = Layer.unwrap(Effect.sync(localPricing));
  static override withDiscountReleaseGates = localPricing;
}
mock.module(
  "@/features/checkout/backend/checkout/checkout-pricing.service",
  () => ({ ...pricing, CheckoutPricingService: TestCheckoutPricingService })
);

// The Calendar source has its own cache boundary. Stand in for its uncached
// installed read, so every recorded cache call belongs to the price list.
const calendarSource = await import(
  "@/features/discounts/calendar-discount-source.server"
);
mock.module("@/features/discounts/calendar-discount-source.server", () => ({
  ...calendarSource,
  loadCalendarDiscountSource: (bookingDate: string) =>
    Effect.runPromise(
      remoteReservationReads.pipe(
        Effect.map(Option.getOrThrow),
        Effect.flatMap((remote) => remote.calendarDiscounts(bookingDate)),
        Effect.provide(ReservationReadsBackendLive)
      )
    ),
}));

const { loadSharedPriceList, loadVisitorPriceList } = await import(
  "./price-list.server"
);
const { openBootSession, disposables } = requestFixtures();

const saleSource = (
  basisPoints: number
): Promise<CalendarSalesSourceResult> => {
  const today = getCurrentWorkspaceDate();
  const discountId = storedDiscountIdSchema.make(
    "019bfe6e-8ef0-7def-8b16-55cfbc82edc1"
  );
  return Effect.runPromise(
    normalizeCalendarSales({
      calendarId: salesCalendarIdSchema.make("synthetic-paired-sales"),
      bookingDate: today.toString(),
      events: [
        {
          id: GoogleCalendarEventIdSchema.make("synthetic-paired-sale"),
          summary: "Synthetic paired sale",
          description: discountId,
          start: { date: today.toString() },
          end: { date: today.add({ days: 1 }).toString() },
        },
      ],
    }).pipe(
      Effect.map(({ sales }) => ({
        complete: true,
        sales: sales.map((sale) => ({
          sale,
          definition: {
            id: discountId,
            labels: { "en-US": "Paired sale", "cs-CZ": "Sleva" },
            adjustment: { kind: "percentage", basisPoints } as const,
            products: [
              { kind: "cowork" },
              { kind: "office" },
              { kind: "table" },
            ] as const,
          },
        })),
      }))
    )
  );
};

/** One installed website with its own paired API, sale and Team Table. */
const openInstalledPreview = async (
  target: PreviewProofTarget,
  { basisPoints, seats }: { basisPoints: number; seats: number }
) => {
  const outage = { pricing: false, tables: false };
  const source = await saleSource(basisPoints);
  const unexpected = () => Effect.die(new Error("Unexpected paired API read"));
  const handlers = Layer.mergeAll(
    ReservationPricingRpcs.toLayer({
      "ReservationPricing.advertisement": (input) =>
        outage.pricing
          ? Effect.fail(new ReservationPricingUnavailable())
          : priceAdvertisement({
              product: input.product,
              discountableSubtotal: input.discountableSubtotal,
              lastServiceDate: input.lastServiceDate,
              calendarSource: input.calendarSource && source,
              bookedAt: Temporal.Instant.from(input.bookedAt),
              locale: "en-US",
            }).pipe(Effect.orDie),
      "ReservationPricing.calendarDiscounts": () => Effect.succeed(source),
      "ReservationPricing.calendarSales": unexpected,
      "ReservationPricing.advertisedPrices": unexpected,
      "ReservationPricing.calendarDefinitions": unexpected,
      "ReservationPricing.previewCode": unexpected,
    }),
    ReservationAvailabilityRpcs.toLayer({
      "ReservationAvailability.tables": () =>
        outage.tables
          ? Effect.fail(new ReservationAvailabilityUnavailable())
          : Effect.succeed([teamTable(seats)]),
      "ReservationAvailability.query": unexpected,
      "ReservationAvailability.meetingStartTimes": unexpected,
      "ReservationAvailability.tableSlots": unexpected,
      "ReservationAvailability.meetingDates": unexpected,
      "ReservationAvailability.activeReservations": unexpected,
      "ReservationAvailability.calendarLimitations": unexpected,
      "ReservationAvailability.officeSeatCapacity": unexpected,
      "ReservationAvailability.faqOccupancy": unexpected,
    }),
    previewCallerLayer,
    previewPricingHostLayer,
    WorkspaceRpcSerialization
  );
  const server = HttpRouter.toWebHandler(
    previewApiRoutes(
      {
        expected: target,
        env: apiEnv(target),
        databaseUrl: Redacted.make(syntheticDatabaseUrl),
      },
      (path) =>
        RpcServer.layerHttp({
          group: ReservationPricingRpcs.merge(ReservationAvailabilityRpcs),
          path,
          protocol: "http",
          disableFatalDefects: true,
        }).pipe(Layer.provide(handlers))
    ),
    { disableLogger: true }
  );
  disposables.push(() => server.dispose());
  const world = bootWorld(
    target,
    recordsFor(bindingFor(own), bindingFor(sibling))
  );
  world.provider.answer = (request) => server.handler(request);
  const { session, close } = await openBootSession(
    world,
    world.dependencies,
    conflictingAmbientConfig
  );
  return {
    outage,
    close,
    calls: () => world.envelopes.length,
    request: <A>(run: () => Promise<A>) =>
      withPreviewFrontendSession(
        session,
        new Request(`${originOf(target)}/en-US/pricing`),
        run
      ),
  };
};

type LoadedPrices = Awaited<ReturnType<typeof loadVisitorPriceList>>;

/** What tells one site's prices from another's. */
const facts = ({ catalog, tables }: LoadedPrices) => ({
  openSpace: catalog.offerings[0]?.advertisedPrice?.price.value,
  kinds: [...new Set<string>(catalog.offerings.map(({ kind }) => kind))],
  tables: tables.prices.map(({ seats, base, advertisedPrice }) => ({
    seats,
    base: base.value,
    price: advertisedPrice?.price.value,
  })),
  complete: catalog.complete && tables.complete,
});

/** The open space at 290 CZK a day and one table, both under one sale. */
const saleFacts = (percent: number, seats: number, kinds = allKinds) => {
  const base = getTableBaseAmount(seats).value;
  return {
    openSpace: (29_000 * (100 - percent)) / 100,
    kinds,
    tables: [{ seats, base, price: (base * (100 - percent)) / 100 }],
    complete: true,
  };
};
const allKinds = ["cowork", "meeting-room", "office"];
const ordinary = saleFacts(20, 8);

const expectNoOrdinaryRead = () => {
  expect(nextCache.calls).toEqual([]);
  expect(localTables).not.toHaveBeenCalled();
  expect(localSales).not.toHaveBeenCalled();
};

const forgetOrdinaryReads = () => {
  nextCache.clear();
  localTables.mockClear();
  localSales.mockClear();
};

beforeEach(() => {
  constantFlags = {
    office_page: true,
    team_table_page: true,
    calendar_sales: true,
    customer_discounts: false,
    discount_codes: false,
  };
  forgetOrdinaryReads();
});

describe("price list on an installed preview", () => {
  test("prices from the paired API without touching a warm website's shared entries", async () => {
    const preview = await openInstalledPreview(own, {
      basisPoints: 1000,
      seats: 4,
    });
    expect(facts(await loadSharedPriceList("en-US"))).toEqual(ordinary);
    const ordinaryCalls = [...nextCache.calls];
    expect(ordinaryCalls).toEqual([
      { cacheLife: "availabilityTables" },
      { cacheTag: [availabilityTags.tables] },
      { cacheLife: "minutes" },
    ]);
    forgetOrdinaryReads();

    for (const phase of ["shell", "retry"] as const) {
      const installed = await preview.request(() =>
        loadSharedPriceList("en-US", phase)
      );
      expect(facts(installed)).toEqual(saleFacts(10, 4));
      expect(installed.variesByVisitor).toBe(false);
    }
    expectNoOrdinaryRead();

    expect(facts(await loadSharedPriceList("en-US"))).toEqual(ordinary);
    expect(nextCache.calls).toEqual(ordinaryCalls);
  });

  test("keeps overlapping requests to two sites and the ordinary website apart", async () => {
    const [first, second] = await Promise.all([
      openInstalledPreview(own, { basisPoints: 1000, seats: 4 }),
      openInstalledPreview(sibling, { basisPoints: 3000, seats: 6 }),
    ]);
    const arrive = makeGate();
    const load = async () => {
      await arrive();
      return loadSharedPriceList("en-US");
    };
    const [firstPrices, secondPrices, ordinaryPrices] = await Promise.all([
      first.request(load),
      second.request(load),
      loadSharedPriceList("en-US"),
    ]);

    expect(facts(firstPrices)).toEqual(saleFacts(10, 4));
    expect(facts(secondPrices)).toEqual(saleFacts(30, 6));
    expect(facts(ordinaryPrices)).toEqual(ordinary);
    // The ordinary website's one table read and its own entry.
    expect(nextCache.calls).toHaveLength(3);
    expect(localTables).toHaveBeenCalledTimes(1);
  });

  test("decides each visitor's own gates over the paired API", async () => {
    constantFlags = {
      calendar_sales: true,
      customer_discounts: false,
      discount_codes: false,
    };
    const preview = await openInstalledPreview(own, {
      basisPoints: 1000,
      seats: 4,
    });
    const arrive = makeGate();
    const visit = (flags: Flags) =>
      visitorFlags.run(flags, () =>
        preview.request(async () => {
          const shared = await loadSharedPriceList("en-US");
          await arrive();
          return { shared, visitor: await loadVisitorPriceList("en-US") };
        })
      );
    const [released, held] = await Promise.all([
      visit({ office_page: true, team_table_page: true }),
      visit({}),
    ]);

    const closed = {
      ...saleFacts(10, 4, ["cowork", "meeting-room"]),
      tables: [],
    };
    for (const { shared } of [released, held]) {
      expect(facts(shared)).toEqual(closed);
      expect(shared.variesByVisitor).toBe(true);
    }
    expect(facts(released.visitor)).toEqual(saleFacts(10, 4));
    expect(facts(held.visitor)).toEqual(closed);
    expectNoOrdinaryRead();
  });

  test("reports each partial read as incomplete and recovers on the retry", async () => {
    const preview = await openInstalledPreview(own, {
      basisPoints: 1000,
      seats: 4,
    });
    preview.outage.tables = true;
    const withoutTables = await preview.request(() =>
      loadSharedPriceList("en-US")
    );
    expect(withoutTables.catalog.complete).toBe(true);
    expect(facts(withoutTables)).toEqual({
      ...saleFacts(10, 4),
      tables: [],
      complete: false,
    });

    preview.outage.tables = false;
    preview.outage.pricing = true;
    const withoutSales = await preview.request(() =>
      loadSharedPriceList("en-US")
    );
    expect(facts(withoutSales)).toEqual({
      ...saleFacts(0, 4),
      complete: false,
    });
    expect(withoutSales.catalog.complete).toBe(false);

    preview.outage.pricing = false;
    expect(
      facts(await preview.request(() => loadSharedPriceList("en-US", "retry")))
    ).toEqual(saleFacts(10, 4));
    expectNoOrdinaryRead();
  });

  test("serves only catalog prices once the request or its session has closed", async () => {
    const preview = await openInstalledPreview(own, {
      basisPoints: 1000,
      seats: 4,
    });
    const load = () =>
      Promise.all([
        loadSharedPriceList("en-US"),
        loadSharedPriceList("en-US", "retry"),
        loadVisitorPriceList("en-US"),
      ]);
    const responded = Promise.withResolvers<void>();
    const { late } = await preview.request(async () => ({
      late: responded.promise.then(() => {
        expect(currentPreviewFrontendRequest()?.isActive()).toBe(false);
        return load();
      }),
    }));
    responded.resolve();
    const afterResponse = await late;
    const afterClose = await preview.request(async () => {
      await preview.close();
      return load();
    });

    for (const prices of [...afterResponse, ...afterClose]) {
      expect(facts(prices)).toEqual({
        openSpace: undefined,
        kinds: ["cowork", "meeting-room"],
        tables: [],
        complete: false,
      });
    }
    expect(afterResponse[0].variesByVisitor).toBe(true);
    expect(preview.calls()).toBe(0);
    expectNoOrdinaryRead();
  });
});
