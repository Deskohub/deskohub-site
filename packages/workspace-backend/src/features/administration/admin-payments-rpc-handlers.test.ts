import { expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import {
  AdminPaymentsRpcs,
  layerCallerContextClient,
} from "@deskohub/workspace-rpc";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Effect, Layer, Option, type Result } from "effect";
import { RpcTest } from "effect/rpc";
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
};

const storageFailure = () =>
  new EffectDrizzleQueryError({
    query: "",
    params: [],
    cause: new Error("Synthetic ledger failure"),
  });

type Scenario =
  | "movements"
  | "queue"
  | "refund"
  | "refundMissing"
  | "refundFailing"
  | "queueDefect";

type Caller = "administrator" | "customer" | "anonymous";

type Calls = { refunded?: string; queueBeforeId?: string };

const runPayments = (scenario: Scenario, caller: Caller = "administrator") => {
  const calls: Calls = {};
  const settlements = Layer.mock(FioPaymentSettlementRepository)({
    listForOrder: () => Effect.succeed([pendingRefund]),
    listForStaff: ({ beforeId }) => {
      calls.queueBeforeId = beforeId;
      return scenario === "queueDefect"
        ? Effect.die(new Error("Synthetic defect"))
        : Effect.succeed([pendingRefund]);
    },
    markManualRefunded: (id) => {
      calls.refunded = id;
      if (scenario === "refundFailing") return Effect.fail(storageFailure());
      return Effect.succeed(
        scenario === "refundMissing"
          ? null
          : { ...pendingRefund, disposition: "refunded", refundedAt }
      );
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
    AdminPaymentsRpcHandlersOver.pipe(Layer.provide(settlements)),
    RequireAdministratorLive.pipe(Layer.provide(grants)),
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
            default:
              return Effect.result(
                client("AdminPayments.recordFioManualRefund", { settlementId })
              );
          }
        }
      ),
      Effect.scoped,
      Effect.provide(layer)
    )
  ).then((result) => ({ result, calls }));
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

test("refuses a settlement that isn't waiting for a refund", async () => {
  expect((await runPayments("refundMissing")).result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "FioRefundUnavailable" },
  });
});

test("reads storage failures and defects as unavailable", async () => {
  for (const scenario of ["refundFailing", "queueDefect"] as const) {
    expect((await runPayments(scenario)).result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "AdminPaymentsUnavailable" },
    });
  }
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
