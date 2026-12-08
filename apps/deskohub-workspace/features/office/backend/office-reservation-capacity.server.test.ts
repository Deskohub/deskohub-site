import "@/shared/testing/workspace-test-env";

import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  DotyposCloudIdSchema,
  DotyposService,
  DotyposTableIdSchema,
} from "@deskohub/dotypos";
import { Effect, Layer } from "effect";

const getTables = mock(() =>
  Effect.succeed([
    {
      _cloudId: DotyposCloudIdSchema.make("synthetic-cloud"),
      display: true,
      enabled: true,
      id: DotyposTableIdSchema.make("synthetic-office"),
      name: "Synthetic office",
      seats: "6",
      tags: ["reservation:office"],
    },
  ])
);
mock.module("@/shared/backend/config/dotypos.config", () => ({
  WorkspaceDotyposLayer: Layer.mock(DotyposService, { getTables }),
}));

const previewModule = await import(
  "@/shared/rpc/workspace-backend-preview.server"
);
let reservationReadsTransport: "local" | "rpc" = "local";
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...previewModule,
  reservationReadsBackend: Effect.sync(() => ({
    transport: reservationReadsTransport,
    preview: undefined,
  })),
}));

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
const officeSeatCapacity = mock(() => Effect.succeed(9));
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: <A, E>(
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (client: {
      readonly officeSeatCapacity: typeof officeSeatCapacity;
    }) => Effect.Effect<A, E>
  ) => Effect.suspend(() => run({ officeSeatCapacity })),
}));

const { loadOfficeReservationSeatCapacity } = await import(
  "./office-reservation-capacity.server"
);

afterEach(() => {
  reservationReadsTransport = "local";
  getTables.mockClear();
  officeSeatCapacity.mockClear();
});

describe("loadOfficeReservationSeatCapacity", () => {
  test("reads the office table from Dotypos on the local transport", async () => {
    await expect(loadOfficeReservationSeatCapacity()).resolves.toBe(6);
    expect(officeSeatCapacity).not.toHaveBeenCalled();
  });

  test("reads the seat capacity through Workspace API on the RPC transport", async () => {
    reservationReadsTransport = "rpc";

    await expect(loadOfficeReservationSeatCapacity()).resolves.toBe(9);
    expect(getTables).not.toHaveBeenCalled();
  });
});
