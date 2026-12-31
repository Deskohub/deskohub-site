import "@/shared/testing/workspace-test-env";
import "@/shared/polyfills/temporal";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import {
  type DotyposReadFailure,
  DotyposReservationIdSchema,
  DotyposReservationSchema,
  DotyposService,
  DotyposTableIdSchema,
  DotyposTableSchema,
  DotyposUnavailable,
} from "@deskohub/dotypos";
import type { GoogleCalendarEventQuery } from "@deskohub/google-calendar";
import * as limitationsModule from "@deskohub/workspace-backend/features/reservation/backend/google-calendar-workspace-limitations.service";
import type { ReservationRecord } from "@deskohub/workspace-backend/features/reservation/backend/reservation-record";
import { Effect, Layer, Schema } from "effect";
import { makeGate } from "@/shared/rpc/preview-frontend-request.test-utils";
import { own, sibling } from "@/shared/rpc/preview-frontend-session.test-utils";
import {
  inventoryPreviews,
  runInInstalledPreview,
  runInStalePreviewContinuation,
} from "@/shared/rpc/preview-public-inventory.test-utils";
import { recordNextCache } from "@/shared/testing/next-cache-recorder.test-utils";
import { availabilityTags } from "@/shared/utils/cache-tags";
import { AdvisoryAvailabilityInventory } from "./availability-inventory";

const {
  GoogleCalendarWorkspaceLimitationsService,
  WorkspaceCalendarLimitation,
} = limitationsModule;

let providerFailure: DotyposReadFailure | undefined;
let dotyposLayerBuilds = 0;
let calendarLayerBuilds = 0;

const table = Schema.decodeUnknownSync(DotyposTableSchema)({
  _cloudId: "synthetic-cloud",
  id: "synthetic-table",
  name: "Synthetic table",
  seats: "2",
  tags: ["cowork:basic"],
});
const reservation = Schema.decodeUnknownSync(DotyposReservationSchema)({
  _branchId: "synthetic-branch",
  _cloudId: "synthetic-cloud",
  _customerId: "synthetic-customer",
  _tableId: DotyposTableIdSchema.make("synthetic-table"),
  endDate: "2099-06-10T15:00:00Z",
  id: DotyposReservationIdSchema.make("synthetic-reservation"),
  note: "Synthetic customer note",
  seats: "1",
  startDate: "2099-06-10T07:00:00Z",
  status: "CONFIRMED",
});
const limitation = WorkspaceCalendarLimitation.FullyOccupied({
  date: "2099-06-10",
  sourceEventId: "synthetic-local-event",
});

const getTables = mock(() =>
  providerFailure ? Effect.fail(providerFailure) : Effect.succeed([table])
);
const listActiveReservationsOverlapping = mock(
  (
    _interval: Parameters<
      typeof DotyposService.Service.listActiveReservationsOverlapping
    >[0]
  ) => Effect.succeed([reservation])
);
const listLimitations = mock((_query: GoogleCalendarEventQuery) =>
  Effect.succeed([limitation])
);
const nextCache = recordNextCache();

mock.module("next/cache", () => nextCache.module);
mock.module("@/shared/backend/config/dotypos.config", () => ({
  WorkspaceDotyposLayer: Layer.unwrap(
    Effect.sync(() => {
      dotyposLayerBuilds += 1;
      return Layer.mock(DotyposService, {
        getTables,
        listActiveReservationsOverlapping,
      });
    })
  ),
}));
mock.module(
  "@deskohub/workspace-backend/features/reservation/backend/google-calendar-workspace-limitations.service",
  () => ({
    ...limitationsModule,
    GoogleCalendarWorkspaceLimitationsService: class extends GoogleCalendarWorkspaceLimitationsService {
      static override Live = Layer.unwrap(
        Effect.sync(() => {
          calendarLayerBuilds += 1;
          return Layer.succeed(GoogleCalendarWorkspaceLimitationsService, {
            listLimitations,
          });
        })
      );
    },
  })
);

const {
  loadSharedActiveReservations,
  loadSharedLimitations,
  loadSharedTables,
  SharedAvailabilityInventoryLive,
} = await import("./availability-inventory-cache.server");

const openInventoryPreview = inventoryPreviews();
beforeEach(() => {
  providerFailure = undefined;
  dotyposLayerBuilds = 0;
  calendarLayerBuilds = 0;
  for (const fn of [
    getTables,
    listActiveReservationsOverlapping,
    listLimitations,
  ]) {
    fn.mockClear();
  }
  nextCache.clear();
});
const interval = {
  startsAt: "2099-06-09T22:00:00.000Z",
  endsAt: "2099-06-10T22:00:00.000Z",
} as const;
const calendarQuery = { from: "2099-06-10", to: "2099-06-10" } as const;
describe("shared availability inventory", () => {
  test("shares only the reservation fields occupancy reads", async () => {
    const reservations = await loadSharedActiveReservations(interval);

    expect(reservations).toEqual([
      {
        id: DotyposReservationIdSchema.make("synthetic-reservation"),
        status: "CONFIRMED",
        _tableId: DotyposTableIdSchema.make("synthetic-table"),
        startDate: "2099-06-10T07:00:00Z",
        endDate: "2099-06-10T15:00:00Z",
        seats: "1",
      },
    ]);
    expect(listActiveReservationsOverlapping).toHaveBeenCalledWith({
      startDate: new Date("2099-06-09T22:00:00.000Z"),
      endDate: new Date("2099-06-10T22:00:00.000Z"),
    });
    expect(nextCache.calls).toEqual([
      { cacheLife: "availabilityReservations" },
      { cacheTag: [availabilityTags.reservations] },
    ]);
  });

  test("tags tables and calendar limitations with their own lifetimes", async () => {
    expect(await loadSharedTables()).toEqual([table]);
    expect(await loadSharedLimitations(calendarQuery)).toEqual([limitation]);

    expect(nextCache.calls).toEqual([
      { cacheLife: "availabilityTables" },
      { cacheTag: [availabilityTags.tables] },
      { cacheLife: "availabilityCalendar" },
      { cacheTag: [availabilityTags.calendar] },
    ]);
  });

  test("keeps a failed load out of the shared cache", async () => {
    providerFailure = new DotyposUnavailable({
      operation: "getTables",
      reason: "server",
      message: "Synthetic outage",
    });

    await expect(loadSharedTables()).rejects.toBeDefined();

    expect(nextCache.calls).toEqual([{ cacheLife: { expire: 0 } }]);
  });

  test("bypasses remote caching on installed previews across warmed ordinary host and interleaved origins", async () => {
    // Warm the ordinary host first.
    expect(await loadSharedTables()).toEqual([table]);
    expect(await loadSharedActiveReservations(interval)).toHaveLength(1);
    expect(await loadSharedLimitations(calendarQuery)).toEqual([limitation]);
    expect(nextCache.calls).toEqual([
      { cacheLife: "availabilityTables" },
      { cacheTag: [availabilityTags.tables] },
      { cacheLife: "availabilityReservations" },
      { cacheTag: [availabilityTags.reservations] },
      { cacheLife: "availabilityCalendar" },
      { cacheTag: [availabilityTags.calendar] },
    ]);

    nextCache.clear();
    dotyposLayerBuilds = 0;
    calendarLayerBuilds = 0;
    getTables.mockClear();
    listActiveReservationsOverlapping.mockClear();
    listLimitations.mockClear();

    const ownTable = Schema.decodeUnknownSync(DotyposTableSchema)({
      _cloudId: "synthetic-own-cloud",
      id: "own-table",
      name: "Own Team Table",
      seats: "6",
      tags: ["reservation:table", "cowork:open-space"],
    });
    const siblingTable = Schema.decodeUnknownSync(DotyposTableSchema)({
      _cloudId: "synthetic-sibling-cloud",
      id: "sibling-table",
      name: "Sibling Team Table",
      seats: "8",
      tags: ["reservation:table", "cowork:open-space"],
    });
    const ownReservation: ReservationRecord = {
      id: DotyposReservationIdSchema.make("own-reservation"),
      status: "CONFIRMED",
      _tableId: DotyposTableIdSchema.make("own-table"),
      startDate: "2099-06-10T08:00:00Z",
      endDate: "2099-06-10T10:00:00Z",
      seats: "6",
    };
    const siblingReservation: ReservationRecord = {
      id: DotyposReservationIdSchema.make("sibling-reservation"),
      status: "NEW",
      _tableId: DotyposTableIdSchema.make("sibling-table"),
      startDate: "2099-06-10T12:00:00Z",
      endDate: "2099-06-10T14:00:00Z",
      seats: "8",
    };
    const ownLimitation = WorkspaceCalendarLimitation.FullyOccupied({
      date: "2099-06-10",
      sourceEventId: "own-event",
    });
    const siblingLimitation = WorkspaceCalendarLimitation.PartiallyOccupied({
      date: "2099-06-10",
      startsAt: "09:00",
      endsAt: "11:00",
      sourceEventId: "sibling-event",
    });

    const tablesGate = makeGate();
    const reservationsGate = makeGate();
    const limitationsGate = makeGate();

    const first = await openInventoryPreview({
      target: own,
      tables: [ownTable],
      reservations: [ownReservation],
      limitations: [ownLimitation],
      onTables: tablesGate,
      onReservations: reservationsGate,
      onLimitations: limitationsGate,
    });
    const second = await openInventoryPreview({
      target: sibling,
      tables: [siblingTable],
      reservations: [siblingReservation],
      limitations: [siblingLimitation],
      onTables: tablesGate,
      onReservations: reservationsGate,
      onLimitations: limitationsGate,
    });

    const readAllFor = (
      preview: Awaited<ReturnType<typeof openInventoryPreview>>,
      path: string
    ) =>
      runInInstalledPreview(preview, path, async () => {
        const [tables, reservations, limitations] = await Promise.all([
          loadSharedTables(),
          loadSharedActiveReservations(interval),
          loadSharedLimitations(calendarQuery),
        ]);
        return { tables, reservations, limitations };
      });

    const [ownResult, siblingResult] = await Promise.all([
      readAllFor(first, "/en-US/reservation/table"),
      readAllFor(second, "/en-US/reservation/table"),
    ]);

    expect(ownResult).toEqual({
      tables: [ownTable],
      reservations: [ownReservation],
      limitations: [ownLimitation],
    });
    expect(siblingResult).toEqual({
      tables: [siblingTable],
      reservations: [siblingReservation],
      limitations: [siblingLimitation],
    });
    expect(nextCache.calls).toEqual([]);
    expect(dotyposLayerBuilds).toBe(0);
    expect(calendarLayerBuilds).toBe(0);
    expect(getTables).not.toHaveBeenCalled();
    expect(listActiveReservationsOverlapping).not.toHaveBeenCalled();
    expect(listLimitations).not.toHaveBeenCalled();

    // SharedAvailabilityInventoryLive also bypasses remote cache in installed previews.
    const ownFromLayer = await runInInstalledPreview(
      first,
      "/en-US/pricing",
      () =>
        Effect.runPromise(
          Effect.flatMap(
            AdvisoryAvailabilityInventory,
            (inv) => inv.tables
          ).pipe(Effect.provide(SharedAvailabilityInventoryLive))
        )
    );
    expect(ownFromLayer).toEqual([ownTable]);
    expect(nextCache.calls).toEqual([]);

    const firstRpc = first.envelopes.filter((entry) => entry.method === "POST");
    const secondRpc = second.envelopes.filter(
      (entry) => entry.method === "POST"
    );
    expect(firstRpc).toHaveLength(4);
    expect(secondRpc).toHaveLength(3);
    expect(
      firstRpc.every(
        (entry) => entry.bound && entry.authorized && entry.privateRequest
      )
    ).toBe(true);
    expect(
      secondRpc.every(
        (entry) => entry.bound && entry.authorized && entry.privateRequest
      )
    ).toBe(true);
    expect(firstRpc[0]?.url).not.toBe(secondRpc[0]?.url);

    // Ordinary host still caches normally afterwards.
    expect(await loadSharedTables()).toEqual([table]);
    expect(nextCache.calls).toEqual([
      { cacheLife: "availabilityTables" },
      { cacheTag: [availabilityTags.tables] },
    ]);
  });

  test("rejects without cache reuse or local fallback when installed preview is unavailable, stale, or revoked", async () => {
    // Warm the ordinary host first to ensure no warmed cache answer is returned.
    expect(await loadSharedTables()).toEqual([table]);
    expect(await loadSharedActiveReservations(interval)).toHaveLength(1);
    expect(await loadSharedLimitations(calendarQuery)).toEqual([limitation]);
    nextCache.clear();
    dotyposLayerBuilds = 0;
    calendarLayerBuilds = 0;
    getTables.mockClear();
    listActiveReservationsOverlapping.mockClear();
    listLimitations.mockClear();

    const unavailablePreview = await openInventoryPreview({
      target: own,
      unavailable: true,
    });
    await runInInstalledPreview(
      unavailablePreview,
      "/en-US/reservation/table",
      async () => {
        await expect(loadSharedTables()).rejects.toBeDefined();
        await expect(
          loadSharedActiveReservations(interval)
        ).rejects.toBeDefined();
        await expect(
          loadSharedLimitations(calendarQuery)
        ).rejects.toBeDefined();
      }
    );

    const preview = await openInventoryPreview({
      target: sibling,
      tables: [table],
      reservations: [
        {
          id: DotyposReservationIdSchema.make("sibling-res"),
          status: "CONFIRMED",
          _tableId: DotyposTableIdSchema.make("synthetic-table"),
          startDate: "2099-06-10T07:00:00Z",
          endDate: "2099-06-10T15:00:00Z",
          seats: "1",
        },
      ],
      limitations: [limitation],
    });
    // Succeed once on the installed preview, then verify stale and revoked fail closed.
    await runInInstalledPreview(
      preview,
      "/en-US/reservation/table",
      async () => {
        expect(await loadSharedTables()).toEqual([table]);
        expect(await loadSharedActiveReservations(interval)).toHaveLength(1);
        expect(await loadSharedLimitations(calendarQuery)).toEqual([
          limitation,
        ]);
      }
    );
    const rpcCountBefore = preview.envelopes.filter(
      (entry) => entry.method === "POST"
    ).length;

    await runInStalePreviewContinuation(
      preview,
      "/en-US/reservation/table",
      async () => {
        await expect(loadSharedTables()).rejects.toBeDefined();
        await expect(
          loadSharedActiveReservations(interval)
        ).rejects.toBeDefined();
        await expect(
          loadSharedLimitations(calendarQuery)
        ).rejects.toBeDefined();
      }
    );

    await runInInstalledPreview(
      preview,
      "/en-US/reservation/table",
      async () => {
        await preview.close();
        await expect(loadSharedTables()).rejects.toBeDefined();
        await expect(
          loadSharedActiveReservations(interval)
        ).rejects.toBeDefined();
        await expect(
          loadSharedLimitations(calendarQuery)
        ).rejects.toBeDefined();
      }
    );

    expect(
      preview.envelopes.filter((entry) => entry.method === "POST").length
    ).toBe(rpcCountBefore);
    expect(nextCache.calls).toEqual([]);
    expect(dotyposLayerBuilds).toBe(0);
    expect(calendarLayerBuilds).toBe(0);
    expect(getTables).not.toHaveBeenCalled();
    expect(listActiveReservationsOverlapping).not.toHaveBeenCalled();
    expect(listLimitations).not.toHaveBeenCalled();
  });
});
