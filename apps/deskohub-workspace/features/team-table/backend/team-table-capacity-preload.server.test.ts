import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import {
  DotyposCloudIdSchema,
  type DotyposReadFailure,
  DotyposService,
  type DotyposTable,
  DotyposTableIdSchema,
  DotyposUnavailable,
} from "@deskohub/dotypos";
import { Duration, Effect, Layer } from "effect";
import { pagePreloadDeadline } from "@/features/reservation/backend/page-preload";
import { makeGate } from "@/shared/rpc/preview-frontend-request.test-utils";
import { own, sibling } from "@/shared/rpc/preview-frontend-session.test-utils";
import {
  inventoryPreviews,
  runInInstalledPreview,
  runInStalePreviewContinuation,
} from "@/shared/rpc/preview-public-inventory.test-utils";

const makeTable = (
  id: string,
  overrides: Partial<DotyposTable> = {}
): DotyposTable => ({
  id: DotyposTableIdSchema.make(id),
  _cloudId: DotyposCloudIdSchema.make("synthetic-cloud"),
  display: true,
  enabled: true,
  name: id,
  seats: "4",
  tags: ["reservation:table", "cowork:open-space"],
  ...overrides,
});

let localTables: readonly DotyposTable[] = [
  makeTable("local-four", { seats: "4" }),
];
let localFailure: DotyposReadFailure | undefined;
let localDelay: Duration.Input | undefined;
let dotyposLayerBuilds = 0;

const getTables = mock(() => {
  const result = localFailure
    ? Effect.fail(localFailure)
    : Effect.succeed(localTables);
  return localDelay
    ? Effect.sleep(localDelay).pipe(Effect.andThen(result))
    : result;
});

mock.module("@/shared/backend/config/dotypos.config", () => ({
  WorkspaceDotyposLayer: Layer.unwrap(
    Effect.sync(() => {
      dotyposLayerBuilds += 1;
      return Layer.mock(DotyposService, { getTables });
    })
  ),
}));

const { preloadTeamTableSeatCapacities } = await import(
  "./team-table-capacity-preload.server"
);

const openTablePreview = inventoryPreviews();
beforeEach(() => {
  localTables = [makeTable("local-four", { seats: "4" })];
  localFailure = undefined;
  localDelay = undefined;
  dotyposLayerBuilds = 0;
  getTables.mockClear();
});
describe("preloadTeamTableSeatCapacities", () => {
  test("reads fresh local Dotypos capacities on ordinary sites and returns null on failures or deadlines", async () => {
    localTables = [
      makeTable("eight", { seats: "8" }),
      makeTable("four", { seats: "4" }),
      makeTable("disabled", { enabled: false, seats: "invalid" }),
    ];

    await expect(
      preloadTeamTableSeatCapacities("reservation.table.load-sizes")
    ).resolves.toEqual([4, 8]);

    localTables = [makeTable("six", { seats: "6" })];
    await expect(
      preloadTeamTableSeatCapacities("reservation.cowork.load-team-table-sizes")
    ).resolves.toEqual([6]);
    expect(getTables).toHaveBeenCalledTimes(2);

    localFailure = new DotyposUnavailable({
      operation: "getTables",
      reason: "server",
      message: "Synthetic local outage",
    });
    await expect(
      preloadTeamTableSeatCapacities("reservation.table.load-sizes")
    ).resolves.toBeNull();

    localFailure = undefined;
    localTables = [makeTable("bad", { seats: "0" })];
    await expect(
      preloadTeamTableSeatCapacities("reservation.table.load-sizes")
    ).resolves.toBeNull();

    localTables = [makeTable("slow", { seats: "4" })];
    localDelay = Duration.sum(pagePreloadDeadline, Duration.millis(250));
    await expect(
      preloadTeamTableSeatCapacities("reservation.table.load-sizes")
    ).resolves.toBeNull();
  });

  test("reads paired preview capacities across interleaved synthetic origins without loading local Dotypos", async () => {
    const arrive = makeGate();
    const first = await openTablePreview({
      target: own,
      tables: [
        makeTable("own-six", { seats: "6" }),
        makeTable("own-four", { seats: "4" }),
        makeTable("own-hidden", { display: false, seats: "12" }),
      ],
      onTables: arrive,
    });
    const second = await openTablePreview({
      target: sibling,
      tables: [
        makeTable("sibling-ten", { seats: "10" }),
        makeTable("sibling-two", { seats: "2" }),
        makeTable("sibling-other", { tags: ["cowork:open-space"], seats: "9" }),
      ],
      onTables: arrive,
    });

    const [ownCapacities, siblingCapacities] = await Promise.all([
      runInInstalledPreview(first, "/en-US/reservation/table", () =>
        preloadTeamTableSeatCapacities("reservation.table.load-sizes")
      ),
      runInInstalledPreview(second, "/en-US/reservation/cowork", () =>
        preloadTeamTableSeatCapacities(
          "reservation.cowork.load-team-table-sizes"
        )
      ),
    ]);

    expect(ownCapacities).toEqual([4, 6]);
    expect(siblingCapacities).toEqual([2, 10]);
    expect(dotyposLayerBuilds).toBe(0);
    expect(getTables).not.toHaveBeenCalled();

    const firstRpc = first.envelopes.filter((entry) => entry.method === "POST");
    const secondRpc = second.envelopes.filter(
      (entry) => entry.method === "POST"
    );
    expect(firstRpc).toHaveLength(1);
    expect(secondRpc).toHaveLength(1);
    expect(firstRpc[0]).toMatchObject({
      bound: true,
      authorized: true,
      privateRequest: true,
    });
    expect(secondRpc[0]).toMatchObject({
      bound: true,
      authorized: true,
      privateRequest: true,
    });
    expect(firstRpc[0]?.url).not.toBe(secondRpc[0]?.url);
  });

  test("returns null without falling back to local Dotypos when paired preview is unavailable, invalid, or misses deadline", async () => {
    const unavailablePreview = await openTablePreview({
      target: own,
      unavailable: true,
    });
    await expect(
      runInInstalledPreview(
        unavailablePreview,
        "/en-US/reservation/table",
        () => preloadTeamTableSeatCapacities("reservation.table.load-sizes")
      )
    ).resolves.toBeNull();

    const invalidPreview = await openTablePreview({
      target: own,
      tables: [makeTable("invalid", { seats: "0" })],
    });
    await expect(
      runInInstalledPreview(invalidPreview, "/en-US/reservation/table", () =>
        preloadTeamTableSeatCapacities("reservation.table.load-sizes")
      )
    ).resolves.toBeNull();

    const slowPreview = await openTablePreview({
      target: sibling,
      tables: [makeTable("slow", { seats: "6" })],
      delay: Duration.sum(pagePreloadDeadline, Duration.millis(250)),
    });
    await expect(
      runInInstalledPreview(slowPreview, "/en-US/reservation/cowork", () =>
        preloadTeamTableSeatCapacities(
          "reservation.cowork.load-team-table-sizes"
        )
      )
    ).resolves.toBeNull();

    expect(dotyposLayerBuilds).toBe(0);
    expect(getTables).not.toHaveBeenCalled();
  });

  test("returns null without contacting paired API or local Dotypos on stale or revoked installed preview scopes", async () => {
    const preview = await openTablePreview({
      target: own,
      tables: [makeTable("own-eight", { seats: "8" })],
    });

    await expect(
      runInInstalledPreview(preview, "/en-US/reservation/table", () =>
        preloadTeamTableSeatCapacities("reservation.table.load-sizes")
      )
    ).resolves.toEqual([8]);
    const rpcCountBefore = preview.envelopes.filter(
      (entry) => entry.method === "POST"
    ).length;

    await expect(
      runInStalePreviewContinuation(preview, "/en-US/reservation/table", () =>
        preloadTeamTableSeatCapacities("reservation.table.load-sizes")
      )
    ).resolves.toBeNull();

    await expect(
      runInInstalledPreview(preview, "/en-US/reservation/cowork", async () => {
        await preview.close();
        return await preloadTeamTableSeatCapacities(
          "reservation.cowork.load-team-table-sizes"
        );
      })
    ).resolves.toBeNull();

    expect(
      preview.envelopes.filter((entry) => entry.method === "POST").length
    ).toBe(rpcCountBefore);
    expect(dotyposLayerBuilds).toBe(0);
    expect(getTables).not.toHaveBeenCalled();

    // Ordinary requests outside the preview scope continue reading local Dotypos.
    localTables = [makeTable("local-twelve", { seats: "12" })];
    await expect(
      preloadTeamTableSeatCapacities("reservation.table.load-sizes")
    ).resolves.toEqual([12]);
    expect(dotyposLayerBuilds).toBe(1);
    expect(getTables).toHaveBeenCalledTimes(1);
  });
});
