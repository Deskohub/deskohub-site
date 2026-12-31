import "@/shared/testing/workspace-test-env";
import "@/shared/polyfills/temporal";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import {
  GoogleCalendarAPIError,
  type GoogleCalendarEvent,
  type IGoogleCalendarService,
} from "@deskohub/google-calendar";
import { GoogleCalendarServiceMock } from "@deskohub/google-calendar/backend/service.mock";
import { BackendUnavailable } from "@deskohub/workspace-rpc";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Effect, Layer, Schema } from "effect";
import * as googleCalendarConfigModule from "@/shared/backend/config/google-calendar.config";
import { recordNextCache } from "@/shared/testing/next-cache-recorder.test-utils";
import * as discountDefinitionRepositoryModule from "./discount-definition.repository";
import { DiscountDefinitionRepositoryMock } from "./discount-definition.repository.mock";
import { storedDiscountIdSchema } from "./persistence-contracts";

const discountId = Schema.decodeUnknownSync(storedDiscountIdSchema)(
  "019bfe6e-8ef0-7def-8b16-55cfbc82edb7"
);

const saleEvent: GoogleCalendarEvent = {
  id: "sale-event",
  summary: "Operator calendar title",
  description: discountId,
  start: { date: "2026-07-14" },
  end: { date: "2026-08-02" },
};

const listEvents = mock<IGoogleCalendarService["listEvents"]>(() =>
  Effect.succeed([saleEvent])
);
const loadById = mock<
  discountDefinitionRepositoryModule.IDiscountDefinitionRepository["loadById"]
>(({ discountId: id }) =>
  Effect.succeed({
    id,
    labels: { "en-US": "Database sale", "cs-CZ": "Databázová sleva" },
    adjustment: { kind: "percentage", basisPoints: 2000 },
    products: [{ kind: "cowork" }],
  })
);
const nextCache = recordNextCache();

mock.module("next/cache", () => nextCache.module);
mock.module("@/shared/backend/config/google-calendar.config", () => ({
  ...googleCalendarConfigModule,
  WorkspaceGoogleCalendarLayer: GoogleCalendarServiceMock({ listEvents }),
  CalendarResourceConfigLive: Layer.succeed(
    googleCalendarConfigModule.CalendarResourceConfig,
    {
      salesCalendarId: Schema.decodeUnknownSync(
        googleCalendarConfigModule.salesCalendarIdSchema
      )("sales-calendar"),
      workspaceLimitationsCalendarId: Schema.decodeUnknownSync(
        googleCalendarConfigModule.workspaceLimitationsCalendarIdSchema
      )("workspace-limitations-calendar"),
    }
  ),
}));
mock.module("./discount-definition.repository", () => ({
  ...discountDefinitionRepositoryModule,
  DiscountDefinitionRepository: class extends discountDefinitionRepositoryModule.DiscountDefinitionRepository {
    static override Default = DiscountDefinitionRepositoryMock({ loadById });
  },
}));

const preview = await import("@/shared/rpc/workspace-backend-preview.server");
let transport: "rpc" | "local" = "local";
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...preview,
  reservationReadsBackend: Effect.sync(() => ({
    transport,
    preview: undefined,
  })),
}));

const sale = {
  calendarId: "sales-calendar",
  eventReference: "sale-event",
  occurrenceReference: "sale-occurrence",
  occurrenceDate: "2026-07-14",
  discountId,
  startsAt: "2026-07-13T22:00:00Z",
  expiresAt: "2026-08-01T22:00:00Z",
  countdownStartsAt: "2026-07-30T22:00:00Z",
  lastDay: "2026-08-01",
};
const definition = {
  id: discountId,
  labels: { "en-US": "Sale", "cs-CZ": "Sleva" },
  adjustment: { kind: "percentage", basisPoints: 2000 },
  products: [{ kind: "cowork" }],
} as const;
const rpc = await import("@/shared/rpc/workspace-rpc-client.server");
const client = {
  calendarSales: mock(() => Effect.succeed({ complete: true, sales: [sale] })),
  calendarDefinitions: mock(() =>
    Effect.succeed({ complete: true, definitions: [definition] })
  ),
  calendarDiscounts: mock(() =>
    Effect.succeed({ complete: true, sales: [{ sale, definition }] })
  ),
};
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpc,
  withWorkspaceRpcClient: <A, E>(
    _caller: Parameters<typeof rpc.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpc.withWorkspaceRpcClient>[1],
    run: (connection: typeof client) => Effect.Effect<A, E>
  ) => Effect.suspend(() => run(client)),
}));

const { calendarDiscountSourceTag, loadCalendarDiscountSource } = await import(
  "./calendar-discount-source.server"
);

beforeEach(() => {
  transport = "local";
  for (const fn of [listEvents, loadById, ...Object.values(client)]) {
    fn.mockClear();
  }
  nextCache.clear();
});

describe("loadCalendarDiscountSource", () => {
  test.each(["local", "rpc"] as const)(
    "gives definitions a longer lifetime than Calendar and tags both (%s)",
    async (mode) => {
      transport = mode;
      const source = await loadCalendarDiscountSource("2026-07-14");

      expect(source.complete).toBe(true);
      expect(source.sales).toHaveLength(1);
      expect(nextCache.calls).toEqual([
        { cacheLife: { revalidate: 21600, expire: 28800 } },
        { cacheTag: [calendarDiscountSourceTag] },
        { cacheLife: "advertisedPricingSources" },
        { cacheTag: [calendarDiscountSourceTag] },
      ]);
    }
  );

  test("keys the definition read by unique sorted IDs and keeps every resolved occurrence", async () => {
    transport = "rpc";
    const second = { ...sale, occurrenceReference: "another" };
    const otherId = "019bfe6e-8ef0-7def-8b16-55cfbc82edb6";
    client.calendarSales.mockImplementationOnce(() =>
      Effect.succeed({
        complete: true,
        sales: [sale, { ...sale, discountId: otherId }, second],
      })
    );
    client.calendarDefinitions.mockImplementationOnce(() =>
      Effect.succeed({ complete: false, definitions: [definition] })
    );
    const source = await loadCalendarDiscountSource("2026-07-14");
    expect(client.calendarDefinitions).toHaveBeenCalledWith({
      ids: [otherId, discountId],
    });
    expect(source.complete).toBe(false);
    expect(source.sales.map(({ sale }) => sale.occurrenceReference)).toEqual([
      "sale-occurrence",
      "another",
    ]);
    expect(client.calendarDiscounts).not.toHaveBeenCalled();
    expect(loadById).not.toHaveBeenCalled();
    expect(nextCache.calls).toEqual([
      { cacheLife: { expire: 0 } },
      { cacheLife: { expire: 0 } },
    ]);
  });

  test.each(["calendarSales", "calendarDefinitions"] as const)(
    "retries the combined read if the backend lacks %s",
    async (method) => {
      transport = "rpc";
      client[method].mockImplementationOnce(() =>
        Effect.fail(new BackendUnavailable({ reason: "unsupported" }))
      );
      const source = await loadCalendarDiscountSource("2026-07-14");
      expect(client.calendarDiscounts).toHaveBeenCalledWith({
        bookingDate: "2026-07-14",
      });
      expect(source.complete).toBe(true);
      expect(source.sales).toHaveLength(1);
      expect(nextCache.calls).toEqual([
        ...(method === "calendarDefinitions"
          ? [{ cacheLife: { expire: 0 } }]
          : []),
        { cacheLife: "advertisedPricingSources" },
        { cacheTag: [calendarDiscountSourceTag] },
      ]);
    }
  );

  test("a failed definitions RPC expires both caches and never retries on the legacy API", async () => {
    transport = "rpc";
    client.calendarDefinitions.mockImplementationOnce(() =>
      Effect.fail(new BackendUnavailable({ reason: "protocol" }))
    );
    await expect(loadCalendarDiscountSource("2026-07-14")).rejects.toThrow();
    expect(client.calendarDiscounts).not.toHaveBeenCalled();
    expect(nextCache.calls).toEqual([
      { cacheLife: { expire: 0 } },
      { cacheLife: { expire: 0 } },
    ]);
  });

  test("a missing definition expires both snapshots even if the RPC reports success", async () => {
    transport = "rpc";
    client.calendarDefinitions.mockImplementationOnce(() =>
      Effect.succeed({ complete: true, definitions: [] })
    );
    const source = await loadCalendarDiscountSource("2026-07-14");
    expect(source).toEqual({ complete: false, sales: [] });
    expect(nextCache.calls).toEqual([
      { cacheLife: { expire: 0 } },
      { cacheLife: { expire: 0 } },
    ]);
  });

  test("an incomplete Calendar cannot share a partial price", async () => {
    listEvents.mockImplementationOnce(() =>
      Effect.succeed([{ ...saleEvent, description: "invalid" }])
    );
    const source = await loadCalendarDiscountSource("2026-07-14");
    expect(source).toEqual({ complete: false, sales: [] });
    expect(nextCache.calls).toEqual([{ cacheLife: { expire: 0 } }]);
  });

  test("an empty calendar needs no definitions", async () => {
    listEvents.mockImplementationOnce(() => Effect.succeed([]));
    const source = await loadCalendarDiscountSource("2026-07-14");
    expect(source).toEqual({ complete: true, sales: [] });
    expect(loadById).not.toHaveBeenCalled();
    expect(nextCache.calls).toEqual([
      { cacheLife: "advertisedPricingSources" },
      { cacheTag: [calendarDiscountSourceTag] },
    ]);
  });

  test("never shares a source missing a discount definition", async () => {
    loadById.mockImplementationOnce(() =>
      Effect.fail(
        new EffectDrizzleQueryError({
          query: "select discount definition",
          params: [],
          cause: new Error("database unavailable"),
        })
      )
    );

    const source = await loadCalendarDiscountSource("2026-07-14");

    expect(source).toEqual({ sales: [], complete: false });
    expect(nextCache.calls).toEqual([
      { cacheLife: { expire: 0 } },
      { cacheLife: { expire: 0 } },
    ]);
  });

  test("marks a failed Calendar load uncacheable before rejecting", async () => {
    listEvents.mockImplementationOnce(() =>
      Effect.fail(
        new GoogleCalendarAPIError({
          operation: "events.list",
          statusCode: 503,
          message: "Unavailable",
          cause: new Error("provider unavailable"),
        })
      )
    );

    await expect(loadCalendarDiscountSource("2026-07-14")).rejects.toThrow();
    expect(nextCache.calls).toEqual([{ cacheLife: { expire: 0 } }]);
  });
});
