import "@/shared/testing/workspace-test-env";

import { beforeEach, expect, mock, test } from "bun:test";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { CheckoutStatusUnavailable } from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";

const previewModule = await import(
  "@/shared/rpc/workspace-backend-preview.server"
);
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...previewModule,
  checkoutBackend: Effect.succeed({ transport: "rpc", preview: undefined }),
}));

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
type RpcClient = Effect.Success<
  ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
>;
const remoteCalls: unknown[] = [];
let remoteResult: Effect.Effect<unknown, unknown> = Effect.die("unset");
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: (
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (
      client: Pick<RpcClient, "paymentReturnDestination">
    ) => Effect.Effect<unknown, unknown>
  ) =>
    run({
      paymentReturnDestination: (payload) => {
        remoteCalls.push(payload);
        return remoteResult;
      },
    }),
}));

const { handleCheckoutPaymentReturn } = await import(
  "./checkout-payment-return-route.server"
);

const invoke = (search: string) =>
  handleCheckoutPaymentReturn(
    new Request(
      `https://deskohub.test/en-US/checkout/pay/return/order-id${search}`
    ),
    { params: Promise.resolve({ locale: "en-US", orderId: "order-id" }) }
  ).pipe(
    // The rpc transport never reads the in-process lookup's services.
    Effect.provide(
      Layer.merge(
        Layer.mock(WorkspaceReservationRepository, {}),
        Layer.mock(WorkspaceDatabase, {})
      )
    ),
    Effect.runPromise
  );

beforeEach(() => {
  remoteCalls.length = 0;
});

test("redirects to the app destination the backend names", async () => {
  remoteResult = Effect.succeed({
    destination: "deskohub://passes/purchases/order-id?after=payment",
  });

  const response = await invoke("?outcome=success&passReturnTarget=native-app");

  expect(response.status).toBe(307);
  expect(response.headers.get("location")).toBe(
    "deskohub://passes/purchases/order-id?after=payment"
  );
  expect(remoteCalls).toEqual([
    { orderId: "order-id", passReturnTarget: "native-app" },
  ]);
});

test("returns to the site status page without a backend destination", async () => {
  for (const result of [
    Effect.succeed({}),
    Effect.fail(new CheckoutStatusUnavailable()),
  ]) {
    remoteResult = result;

    const response = await invoke("?outcome=cancelled");

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "https://deskohub.test/en-US/reservation/status/order-id?outcome=cancelled"
    );
  }
  expect(remoteCalls).toEqual([
    { orderId: "order-id" },
    { orderId: "order-id" },
  ]);
});
