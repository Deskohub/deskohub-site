import { expect, test } from "bun:test";
import { NexiOperationIdSchema, NexiOrderIdSchema } from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  AdminPaymentsRpcs,
  layerCallerContextClient,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Result } from "effect";
import { RpcTest } from "effect/rpc";
import { inMemoryAdministrationActionLog } from "../../shared/testing/administration-action-log-fixtures";
import {
  capturedCloudLog,
  crash,
  crashCauses,
  databaseFailure,
  databaseFailureCauses,
  expectFailureLogged,
} from "../../shared/testing/cloud-log-fixtures";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import {
  RequireAdministratorLive,
  WorkspaceSessionAuthority,
} from "../account/auth/rpc-session";
import { AccountRoleGrants } from "../administrators/backend/account-role-grants.service";
import {
  FioPaymentSettlementRepository,
  type FioStaffSettlement,
} from "../checkout/backend/repositories/fio-payment-settlement.repository";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { AdminPaymentsRpcHandlersOver } from "./admin-payments-rpc-handlers";
import {
  type AdministrationOrder,
  PaymentAdministrationService,
} from "./payment-administration.service";

const actionLog = inMemoryAdministrationActionLog();

const settlementId = "0199a6f0-0000-7000-8000-000000000001";
const orderId = orderIdSchema.make("0199a6f0-0000-7000-8000-0000000000aa");
const refundedAt = Temporal.Instant.from("2026-11-02T10:00:00Z");

const pendingRefund: FioStaffSettlement = {
  id: settlementId,
  orderId,
  paymentAttemptId: null,
  accountKey: "synthetic-account",
  movementId: "synthetic-movement",
  variableSymbol: "1234567890",
  amountValue: 125_000,
  currency: "CZK",
  decimalAmount: null,
  bookingDate: "2026-11-01",
  observedAt: Temporal.Instant.from("2026-11-01T10:00:00Z"),
  disposition: "refund_required",
  discrepancyReason: null,
  refundedAt: null,
  refundTargetValue: 125_000,
  canRecordRefund: true,
  orderKind: "reservation",
  recoveryNeededReview: false,
};

const nexiOrderId = NexiOrderIdSchema.make("synthetic-nexi-order");
const nexiOperationId = NexiOperationIdSchema.make("synthetic-operation");
const reservationId = workspaceReservationIdSchema.make(
  "synthetic-reservation"
);
const money = { value: 125_000, exponent: 2, currency: "CZK" };
const nexiOperation = {
  orderId: nexiOrderId,
  operationId: nexiOperationId,
  operationType: "AUTHORIZATION",
};
const administrationOrder: AdministrationOrder = {
  orderId: nexiOrderId,
  provider: {
    orderId: nexiOrderId,
    operations: [nexiOperation],
  },
  providerAvailable: true,
  providerStatus: "available",
  link: {
    paymentAttemptId: paymentAttemptIdSchema.make("synthetic-payment-attempt"),
    reservationId,
    state: "paid",
    refundState: "not_required",
    stateLabel: "Paid",
    failureCode: null,
    amount: money,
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

type Scenario =
  | "movements"
  | "queue"
  | "refund"
  | "refundUnmatched"
  | "refundMissing"
  | "refundFailing"
  | "queueDefect"
  | "orders"
  | "order"
  | "operations"
  | "operation"
  | "ordersFailing";

type Caller = "administrator" | "customer" | "anonymous";

type Calls = {
  refunded?: string;
  queueBeforeId?: string;
  ordersInput?: unknown;
  operationsInput?: unknown;
  loadedOrder?: string;
  loadedOperation?: string;
};

const runPayments = (scenario: Scenario, caller: Caller = "administrator") => {
  const calls: Calls = {};
  const log = capturedCloudLog();
  const settlements = Layer.mock(FioPaymentSettlementRepository)({
    listForOrder: () => Effect.succeed([pendingRefund]),
    listForStaff: ({ beforeId }) => {
      calls.queueBeforeId = beforeId;
      return scenario === "queueDefect"
        ? Effect.die(crash())
        : Effect.succeed([pendingRefund]);
    },
    markManualRefunded: (id) => {
      calls.refunded = id;
      if (scenario === "refundFailing") return Effect.fail(databaseFailure());
      return Effect.succeed(
        scenario === "refundMissing"
          ? null
          : {
              ...pendingRefund,
              ...(scenario === "refundUnmatched" && { orderId: null }),
              disposition: "refunded",
              refundedAt,
            }
      );
    },
  });
  const payments = Layer.mock(PaymentAdministrationService)({
    listOrders: (input) => {
      calls.ordersInput = input;
      return scenario === "ordersFailing"
        ? Effect.fail(databaseFailure())
        : Effect.succeed({
            items: [administrationOrder],
            providerAvailable: true,
            truncated: false,
          });
    },
    loadOrder: (id) => {
      calls.loadedOrder = id;
      return Effect.succeed(administrationOrder);
    },
    listOperations: (input) => {
      calls.operationsInput = input;
      return Effect.succeed({
        items: [
          {
            ...nexiOperation,
            linkedReservationId: reservationId,
            linkedPassId: null,
          },
        ],
        providerAvailable: true,
        truncated: true,
      });
    },
    loadOperation: (id) => {
      calls.loadedOperation = id;
      return Effect.succeed({
        operationId: id,
        operation: null,
        providerAvailable: true,
        providerStatus: "not_found",
        linkedReservationId: null,
        linkedPassId: null,
      });
    },
  });
  const session = Layer.succeed(WorkspaceSessionAuthority, {
    getSession: async () =>
      caller === "anonymous"
        ? null
        : {
            user: {
              id: customerAccountIdSchema.make("synthetic-actor"),
              email: testEmailAddress("payments-rpc-actor"),
              emailVerified: true,
              name: "Synthetic administrator",
              createdAt: new Date(0),
              updatedAt: new Date(0),
              deletionRequestedAt: null,
            },
          },
  });
  const reviewers = Layer.mock(ReviewAccounts)({
    isReviewAccount: () => Effect.succeed(false),
  });
  const grants = Layer.mock(AccountRoleGrants)({
    has: () => Effect.succeed(caller === "administrator"),
  });
  const callerContext = layerCallerContextClient({
    correlationId: crypto.randomUUID(),
    locale: "cs-CZ",
    clientAddress: Option.none(),
    userAgent: Option.none(),
    cookie: "__Secure-better-auth.session_token=synthetic-session",
  });
  const layer = Layer.mergeAll(
    AdminPaymentsRpcHandlersOver.pipe(
      Layer.provide(Layer.merge(settlements, payments))
    ),
    RequireAdministratorLive.pipe(
      Layer.provide(Layer.merge(grants, actionLog.layer))
    ),
    CallerContextLive.pipe(Layer.provide(Layer.merge(session, reviewers))),
    callerContext
  );
  return Effect.runPromise(
    RpcTest.makeClient(AdminPaymentsRpcs, { flatten: true }).pipe(
      Effect.flatMap(
        (client): Effect.Effect<Result.Result<unknown, unknown>> => {
          switch (scenario) {
            case "movements":
              return Effect.result(
                client("AdminPayments.listFioOrderMovements", { orderId })
              );
            case "queue":
            case "queueDefect":
              return Effect.result(
                client("AdminPayments.listFioSettlementQueue", {
                  kind: "refund_required",
                  beforeId: settlementId,
                })
              );
            case "orders":
            case "ordersFailing":
              return Effect.result(
                client("AdminPayments.listOrders", {
                  fromTime: "2026-11-01T00:00:00Z",
                  maxRecords: 50,
                })
              );
            case "order":
              return Effect.result(
                client("AdminPayments.loadOrder", { orderId: nexiOrderId })
              );
            case "operations":
              return Effect.result(
                client("AdminPayments.listOperations", {
                  maxRecords: 100,
                  channel: "synthetic-channel",
                })
              );
            case "operation":
              return Effect.result(
                client("AdminPayments.loadOperation", {
                  operationId: nexiOperationId,
                })
              );
            default:
              return Effect.result(
                client("AdminPayments.recordFioManualRefund", { settlementId })
              );
          }
        }
      ),
      Effect.scoped,
      Effect.provide(Layer.merge(layer, log.layer))
    )
  ).then((result) => ({ result, calls, lines: log.lines }));
};

const wireSettlement = {
  ...pendingRefund,
  observedAt: "2026-11-01T10:00:00Z",
  refundedAt: null,
};

test("lists an order's FIO movements with instants on the wire", async () => {
  expect((await runPayments("movements")).result).toMatchObject({
    _tag: "Success",
    success: [wireSettlement],
  });
});

test("pages the staff queue before the given settlement", async () => {
  const { result, calls } = await runPayments("queue");
  expect(result).toMatchObject({ _tag: "Success", success: [wireSettlement] });
  expect(calls.queueBeforeId).toBe(settlementId);
});

test("records a manual refund as a mutation", async () => {
  const { result, calls } = await runPayments("refund");
  expect(result).toMatchObject({
    _tag: "Success",
    success: {
      result: { orderId, refundedAt: "2026-11-02T10:00:00Z" },
      invalidated: [],
    },
  });
  expect(calls.refunded).toBe(settlementId);
});

test("records the return of a transfer that belongs to no order", async () => {
  expect((await runPayments("refundUnmatched")).result).toEqual(
    Result.succeed({
      result: { refundedAt: "2026-11-02T10:00:00Z" },
      invalidated: [],
    })
  );
});

test("refuses a settlement that isn't waiting for a refund", async () => {
  expect((await runPayments("refundMissing")).result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "FioRefundUnavailable" },
  });
});

test("reads storage failures and defects as unavailable", async () => {
  for (const [scenario, rpc, causes] of [
    [
      "refundFailing",
      "AdminPayments.recordFioManualRefund",
      databaseFailureCauses,
    ],
    ["queueDefect", "AdminPayments.listFioSettlementQueue", crashCauses],
    ["ordersFailing", "AdminPayments.listOrders", databaseFailureCauses],
  ] as const) {
    const { result, lines } = await runPayments(scenario);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "AdminPaymentsUnavailable" },
    });
    expectFailureLogged(lines, {
      rpc,
      answer: "AdminPaymentsUnavailable",
      causes,
    });
  }
});

const successOf = (result: Result.Result<unknown, unknown>) =>
  Result.isSuccess(result) ? result.success : result;

test("lists Nexi orders with their local payment links", async () => {
  const { result, calls } = await runPayments("orders");
  expect(successOf(result)).toEqual({
    items: [administrationOrder],
    providerAvailable: true,
    truncated: false,
  });
  expect(calls.ordersInput).toEqual({
    fromTime: "2026-11-01T00:00:00Z",
    maxRecords: 50,
  });
});

test("loads one Nexi order by its identifier", async () => {
  const { result, calls } = await runPayments("order");
  expect(successOf(result)).toEqual(administrationOrder);
  expect(calls.loadedOrder).toBe(nexiOrderId);
});

test("lists Nexi operations with the filters the caller sent", async () => {
  const { result, calls } = await runPayments("operations");
  expect(successOf(result)).toEqual({
    items: [
      {
        ...nexiOperation,
        linkedReservationId: reservationId,
        linkedPassId: null,
      },
    ],
    providerAvailable: true,
    truncated: true,
  });
  expect(calls.operationsInput).toEqual({
    maxRecords: 100,
    channel: "synthetic-channel",
  });
});

test("loads one Nexi operation by its identifier", async () => {
  const { result, calls } = await runPayments("operation");
  expect(successOf(result)).toEqual({
    operationId: nexiOperationId,
    operation: null,
    providerAvailable: true,
    providerStatus: "not_found",
    linkedReservationId: null,
    linkedPassId: null,
  });
  expect(calls.loadedOperation).toBe(nexiOperationId);
});

test("refuses order reads without an administrator grant", async () => {
  const { result, calls } = await runPayments("orders", "customer");
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "CallerForbidden" },
  });
  expect(calls.ordersInput).toBeUndefined();
});

test("refuses a customer without an administrator grant", async () => {
  const { result, calls } = await runPayments("refund", "customer");
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "CallerForbidden" },
  });
  expect(calls.refunded).toBeUndefined();
});

test("refuses a signed-out caller", async () => {
  const { result, calls } = await runPayments("refund", "anonymous");
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "CallerUnauthenticated" },
  });
  expect(calls.refunded).toBeUndefined();
});
