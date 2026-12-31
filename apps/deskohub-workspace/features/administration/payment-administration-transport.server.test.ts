import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import { NexiOperationIdSchema, NexiOrderIdSchema } from "@deskohub/nexi";
import {
  AdminPaymentsUnavailable,
  StaffOperationListRequest,
  StaffOrderListRequest,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import { orderIdSchema } from "@/features/order";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { AdministrationService } from "./administration.service";
import type { AdministrationOrder } from "./payment-administration.service";

const requestContext = await import(
  "@/shared/backend/workspace-request-context"
);
mock.module("@/shared/backend/workspace-request-context", () => ({
  ...requestContext,
  currentRequestHeaders: Effect.succeed(new Headers()),
}));

let transport: "local" | "rpc" = "rpc";
const previewModule = await import(
  "@/shared/rpc/workspace-backend-preview.server"
);
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...previewModule,
  administrationBackend: Effect.sync(() => ({
    transport,
    preview: undefined,
  })),
}));

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
type RpcClient = Effect.Success<
  ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
>;
type PaymentsClient = Pick<
  RpcClient,
  | "listStaffOrders"
  | "loadStaffOrder"
  | "listStaffOperations"
  | "loadStaffOperation"
>;

const remoteCalls: unknown[] = [];
let remoteResults: Partial<{
  [K in keyof PaymentsClient]: ReturnType<PaymentsClient[K]>;
}> = {};
const answer =
  <K extends keyof PaymentsClient>(name: K) =>
  (payload: Parameters<PaymentsClient[K]>[0]) => {
    remoteCalls.push({ name, payload });
    return remoteResults[name] ?? Effect.die(`Unexpected call to ${name}`);
  };
const remote = mock(
  (
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (client: PaymentsClient) => Effect.Effect<unknown, unknown>
  ) =>
    run({
      // The real client builds the payload with the request schema, which
      // refuses a key set to undefined.
      listStaffOrders: (payload: typeof StaffOrderListRequest.Type) =>
        answer("listStaffOrders")(StaffOrderListRequest.make(payload)),
      loadStaffOrder: answer("loadStaffOrder"),
      listStaffOperations: (payload: typeof StaffOperationListRequest.Type) =>
        answer("listStaffOperations")(StaffOperationListRequest.make(payload)),
      loadStaffOperation: answer("loadStaffOperation"),
    })
);
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: remote,
}));

const {
  listPaymentOperations,
  listPaymentOperationsRemote,
  listPaymentOrders,
  listPaymentOrdersRemote,
  loadPaymentOperation,
  loadPaymentOperationRemote,
  loadPaymentOrder,
  loadPaymentOrderRemote,
} = await import("./payment-administration-transport.server");

const orderId = NexiOrderIdSchema.make("synthetic-nexi-order");
const operationId = NexiOperationIdSchema.make("synthetic-operation");
const reservationId = workspaceReservationIdSchema.make(
  "synthetic-reservation"
);
const operation = {
  orderId,
  operationId,
  operationType: "AUTHORIZATION",
  cancelledOperationId: undefined,
};
const order: AdministrationOrder = {
  orderId,
  provider: { orderId, operations: [operation] },
  providerAvailable: true,
  providerStatus: "available",
  link: {
    paymentAttemptId: paymentAttemptIdSchema.make("synthetic-payment-attempt"),
    reservationId,
    state: "paid",
    refundState: "not_required",
    stateLabel: "Paid",
    failureCode: null,
    amount: { value: 125_000, exponent: 2, currency: "CZK" },
    refundTarget: null,
    refundedAmount: null,
    refundedAt: null,
    attemptCreatedAt: "2026-11-01T09:00:00Z",
    providerOrderCreatedAt: null,
    providerOrderCreatedAtEstimated: true,
    updatedAt: "2026-11-01T09:05:00Z",
  },
  passLink: null,
};
const passId = orderIdSchema.make("01980000-0000-7000-8000-0000000000bb");
const passOrder = {
  ...order,
  link: null,
  passLink: {
    paymentAttemptId: paymentAttemptIdSchema.make("synthetic-pass-attempt"),
    passId,
    state: "paid",
    refundState: "not_required",
    statusLabel: "Paid",
    failureCode: null,
    amount: { value: 125_000, exponent: 2, currency: "CZK" },
    refundTarget: null,
    refundedAmount: null,
    refundedAt: null,
    attemptCreatedAt: "2026-11-01T09:00:00Z",
    providerOrderCreatedAt: null,
    providerOrderCreatedAtEstimated: true,
    updatedAt: "2026-11-01T09:05:00Z",
  },
} satisfies AdministrationOrder;

const localCalls: unknown[] = [];
const local = Layer.mock(AdministrationService)({
  listOrders: (input) => {
    localCalls.push({ name: "listOrders", input });
    return Effect.succeed({
      items: [order],
      providerAvailable: true,
      truncated: false,
    });
  },
  loadOrder: (id) => {
    localCalls.push({ name: "loadOrder", id });
    return Effect.succeed(order);
  },
});

const run = <A, E>(effect: Effect.Effect<A, E, AdministrationService>) =>
  Effect.runPromise(Effect.provide(effect, local));

beforeEach(() => {
  remoteResults = {};
  transport = "rpc";
  remoteCalls.length = 0;
  localCalls.length = 0;
  remote.mockClear();
});

describe("payment administration transport", () => {
  test("reads orders locally by default without the backend", async () => {
    transport = "local";
    const range = { fromTime: "2026-11-01T00:00:00Z", maxRecords: 50 };

    expect(await run(listPaymentOrders("en-US", range))).toEqual({
      items: [order],
      providerAvailable: true,
      truncated: false,
    });
    expect(await run(loadPaymentOrder("en-US", orderId))).toEqual(order);
    expect(localCalls).toEqual([
      { name: "listOrders", input: range },
      { name: "loadOrder", id: orderId },
    ]);
    expect(remote).not.toHaveBeenCalled();
  });

  test("reads orders from the backend with identifiers restored", async () => {
    remoteResults.listStaffOrders = Effect.succeed({
      items: [order],
      providerAvailable: true,
      truncated: true,
    });
    const range = { toTime: "2026-11-30T00:00:00Z", maxRecords: 50 };

    expect(await run(listPaymentOrders("en-US", range))).toEqual({
      items: [order],
      providerAvailable: true,
      truncated: true,
    });
    remoteResults.loadStaffOrder = Effect.succeed(order);
    expect(await run(loadPaymentOrder("en-US", orderId))).toEqual(order);
    expect(remoteCalls).toEqual([
      { name: "listStaffOrders", payload: range },
      { name: "loadStaffOrder", payload: { orderId } },
    ]);
    expect(localCalls).toHaveLength(0);
  });

  test("reads operations from the backend", async () => {
    const linked = {
      ...operation,
      linkedReservationId: reservationId,
      linkedPassId: null,
    };
    remoteResults.listStaffOperations = Effect.succeed({
      items: [linked],
      providerAvailable: false,
      truncated: false,
    });
    const filters = { maxRecords: 100, channel: "synthetic-channel" };

    expect(await run(listPaymentOperations("en-US", filters))).toEqual({
      items: [linked],
      providerAvailable: false,
      truncated: false,
    });
    const detail = {
      operationId,
      operation: null,
      providerAvailable: true,
      providerStatus: "not_found" as const,
      linkedReservationId: null,
      linkedPassId: null,
    };
    remoteResults.loadStaffOperation = Effect.succeed(detail);
    expect(await run(loadPaymentOperation("en-US", operationId))).toEqual(
      detail
    );
    expect(remoteCalls).toEqual([
      { name: "listStaffOperations", payload: filters },
      { name: "loadStaffOperation", payload: { operationId } },
    ]);
  });

  test("reads pass orders, and an older backend's answer without them", async () => {
    remoteResults.loadStaffOrder = Effect.succeed(passOrder);
    expect(await run(loadPaymentOrder("en-US", orderId))).toEqual(passOrder);

    const { passLink: _, ...olderOrder } = passOrder;
    remoteResults.loadStaffOrder = Effect.succeed(olderOrder);
    expect(await run(loadPaymentOrder("en-US", orderId))).toEqual({
      ...olderOrder,
      passLink: null,
    });

    const linked = {
      ...operation,
      linkedReservationId: null,
      linkedPassId: passId,
    };
    const olderOperation = { ...operation, linkedReservationId: null };
    remoteResults.listStaffOperations = Effect.succeed({
      items: [linked, olderOperation],
      providerAvailable: true,
      truncated: false,
    });
    const { items } = await run(listPaymentOperations("en-US", {}));
    expect(items).toEqual([linked, { ...olderOperation, linkedPassId: null }]);
  });

  test("sends an unfiltered window without the absent keys", async () => {
    remoteResults.listStaffOrders = Effect.succeed({
      items: [],
      providerAvailable: true,
      truncated: false,
    });
    remoteResults.listStaffOperations = Effect.succeed({
      items: [],
      providerAvailable: true,
      truncated: false,
    });
    const unfiltered = {
      fromTime: undefined,
      toTime: undefined,
      maxRecords: 100,
      channel: undefined,
      operationType: undefined,
    };

    await run(listPaymentOrders("en-US", unfiltered));
    await run(listPaymentOperations("en-US", unfiltered));
    expect(remoteCalls).toEqual([
      { name: "listStaffOrders", payload: { maxRecords: 100 } },
      { name: "listStaffOperations", payload: { maxRecords: 100 } },
    ]);
    for (const call of remoteCalls)
      expect(Object.keys(Object(call).payload)).toEqual(["maxRecords"]);
  });

  test("passes a backend refusal through", async () => {
    remoteResults.loadStaffOrder = Effect.fail(new AdminPaymentsUnavailable());

    const failure = await Effect.runPromise(
      Effect.flip(Effect.provide(loadPaymentOrder("en-US", orderId), local))
    );
    expect(failure).toBeInstanceOf(AdminPaymentsUnavailable);
  });

  test("exports reusable typed remote callbacks for orders and operations", async () => {
    const { withAdministrationBackend } = await import(
      "@/shared/rpc/administration-transport.server"
    );

    remoteResults.listStaffOrders = Effect.succeed({
      items: [order],
      providerAvailable: false,
      truncated: false,
    });
    expect(
      await Effect.runPromise(
        withAdministrationBackend(
          "en-US",
          listPaymentOrdersRemote({ maxRecords: 50 })
        )
      )
    ).toEqual({
      items: [order],
      providerAvailable: false,
      truncated: false,
    });

    remoteResults.loadStaffOrder = Effect.succeed(order);
    expect(
      await Effect.runPromise(
        withAdministrationBackend("en-US", loadPaymentOrderRemote(orderId))
      )
    ).toEqual(order);

    remoteResults.listStaffOperations = Effect.succeed({
      items: [],
      providerAvailable: false,
      truncated: false,
    });
    expect(
      await Effect.runPromise(
        withAdministrationBackend(
          "en-US",
          listPaymentOperationsRemote({ maxRecords: 100 })
        )
      )
    ).toEqual({
      items: [],
      providerAvailable: false,
      truncated: false,
    });

    const detail = {
      operationId,
      operation: null,
      providerAvailable: false,
      providerStatus: "unavailable" as const,
      linkedReservationId: null,
      linkedPassId: null,
    };
    remoteResults.loadStaffOperation = Effect.succeed(detail);
    expect(
      await Effect.runPromise(
        withAdministrationBackend(
          "en-US",
          loadPaymentOperationRemote(operationId)
        )
      )
    ).toEqual(detail);
  });
});
