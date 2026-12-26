import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import { Effect, Layer } from "effect";

const previewModule = await import(
  "@/shared/rpc/workspace-backend-preview.server"
);
let transport: "local" | "rpc" = "rpc";
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...previewModule,
  checkoutBackend: Effect.sync(() => ({ transport, preview: undefined })),
}));

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
type RpcClient = Effect.Success<
  ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
>;
const remoteCalls: Array<{ readonly accountKey: string }> = [];
let remoteResult: Effect.Effect<{ readonly healthy: boolean }, unknown> =
  Effect.succeed({ healthy: true });
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: (
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (
      client: Pick<RpcClient, "checkFioAccountHealth">
    ) => Effect.Effect<unknown, unknown>
  ) =>
    run({
      checkFioAccountHealth: (payload) => {
        remoteCalls.push(payload);
        return remoteResult;
      },
    }),
}));

const { checkPublicFioAccountHealth, FioAccountHealth } = await import(
  "./public-reservation-payment-account"
);

describe("checkPublicFioAccountHealth transport routing", () => {
  beforeEach(() => {
    transport = "rpc";
    remoteCalls.length = 0;
    remoteResult = Effect.succeed({ healthy: true });
  });

  test("routes through Checkout.checkFioAccountHealth on Cloud Run when remote transport is active", async () => {
    let localCalled = false;
    const localLayer = Layer.succeed(FioAccountHealth, {
      isAccountHealthy: () =>
        Effect.sync(() => {
          localCalled = true;
          return false;
        }),
    });

    const healthy = await Effect.runPromise(
      checkPublicFioAccountHealth("synthetic-account-key", "cs-CZ").pipe(
        Effect.provide(localLayer)
      )
    );
    expect(healthy).toBe(true);
    expect(remoteCalls).toEqual([{ accountKey: "synthetic-account-key" }]);
    expect(localCalled).toBe(false);

    remoteResult = Effect.succeed({ healthy: false });
    const unhealthy = await Effect.runPromise(
      checkPublicFioAccountHealth("synthetic-account-key", "cs-CZ").pipe(
        Effect.provide(localLayer)
      )
    );
    expect(unhealthy).toBe(false);
    expect(remoteCalls).toHaveLength(2);
  });

  test("uses local FioAccountHealth when transport is local", async () => {
    transport = "local";
    const localCalls: string[] = [];
    const localLayer = Layer.succeed(FioAccountHealth, {
      isAccountHealthy: (accountKey) =>
        Effect.sync(() => {
          localCalls.push(accountKey);
          return true;
        }),
    });

    const healthy = await Effect.runPromise(
      checkPublicFioAccountHealth("synthetic-account-key", "en-US").pipe(
        Effect.provide(localLayer)
      )
    );
    expect(healthy).toBe(true);
    expect(localCalls).toEqual(["synthetic-account-key"]);
    expect(remoteCalls).toEqual([]);
  });
});
