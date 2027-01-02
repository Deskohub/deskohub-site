import { expect, spyOn, test } from "bun:test";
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
import { FetchHttpClient } from "effect/http";
import { RpcTest } from "effect/rpc";
import { makeRecordingWorkspaceDatabase } from "../../db/recording-database.test-utils";
import { previewTaskPublication } from "../../shared/backend/queue/preview-task-publication";
import {
  PreviewExternalProviders,
  previewExternalProviders,
} from "../../shared/preview-external-providers";
import {
  forgedPublication,
  validTaskPublicationFor,
} from "../../shared/preview-host-markers.test-utils";
import {
  bindingFor,
  observingConfig,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
} from "../../shared/preview-runtime.test-utils";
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
import {
  refusedCheckoutProviders,
  withNexiCredentials,
} from "../checkout/checkout-payment-host.test-utils";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import {
  AdminPaymentsRpcHandlers,
  AdminPaymentsRpcHandlersOver,
  paymentAdministrationPerCall,
} from "./admin-payments-rpc-handlers";
import {
  type AdministrationOrder,
  PaymentAdministrationService,
} from "./payment-administration.service";
import { withPreviewLocalPaymentAdministration } from "./payment-administration-provider";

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
const nexiPassOrderId = NexiOrderIdSchema.make("synthetic-nexi-pass-order");
const nexiOperationId = NexiOperationIdSchema.make("synthetic-operation");
const reservationId = workspaceReservationIdSchema.make(
  "synthetic-reservation"
);
const passId = orderIdSchema.make("0199a6f0-0000-7000-8000-0000000000bb");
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

const sessionLayer = (caller: Caller) =>
  Layer.succeed(WorkspaceSessionAuthority, {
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

const callerContext = layerCallerContextClient({
  correlationId: crypto.randomUUID(),
  locale: "cs-CZ",
  clientAddress: Option.none(),
  userAgent: Option.none(),
  cookie: "__Secure-better-auth.session_token=synthetic-session",
});

const makeClient = () =>
  RpcTest.makeClient(AdminPaymentsRpcs, { flatten: true });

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
  const reviewers = Layer.mock(ReviewAccounts)({
    isReviewAccount: () => Effect.succeed(false),
  });
  const grants = Layer.mock(AccountRoleGrants)({
    has: () => Effect.succeed(caller === "administrator"),
  });
  const layer = Layer.mergeAll(
    AdminPaymentsRpcHandlersOver.pipe(
      Layer.provide(Layer.merge(settlements, payments))
    ),
    RequireAdministratorLive.pipe(
      Layer.provide(Layer.merge(grants, actionLog.layer))
    ),
    CallerContextLive.pipe(
      Layer.provide(Layer.merge(sessionLayer(caller), reviewers))
    ),
    callerContext
  );
  return Effect.runPromise(
    makeClient().pipe(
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

const localPaidAttemptFields = [
  "paid",
  "not_required",
  null, // refundTargetValue
  null, // refundedAmountValue
  null, // refundedAt
  null, // failureCode
  null, // unpaidOutcome
  125_000,
  2,
  "CZK",
  "2026-11-01T09:00:00Z",
  null,
  true,
  "2026-11-01T09:05:00Z",
] as const;

const localNexiOrderRow = [
  "synthetic-payment-attempt",
  nexiOrderId,
  reservationId,
  null,
  ...localPaidAttemptFields,
] as const;

const localNexiPassOrderRow = [
  "synthetic-pass-payment-attempt",
  nexiPassOrderId,
  null,
  passId,
  ...localPaidAttemptFields,
] as const;

const expectedLocalOnlyOrder: AdministrationOrder = {
  ...administrationOrder,
  provider: null,
  providerAvailable: false,
  providerStatus: "unavailable",
  link: administrationOrder.link
    ? {
        ...administrationOrder.link,
        abandoned: false,
        providerOrderCreatedAt: "2026-11-01T09:00:00Z",
      }
    : null,
  passLink: null,
};

const expectedLocalOnlyPassOrder: AdministrationOrder = {
  orderId: nexiPassOrderId,
  provider: null,
  providerAvailable: false,
  providerStatus: "unavailable",
  link: null,
  passLink: {
    paymentAttemptId: paymentAttemptIdSchema.make(
      "synthetic-pass-payment-attempt"
    ),
    passId,
    state: "paid",
    refundState: "not_required",
    abandoned: false,
    statusLabel: "Paid",
    failureCode: null,
    amount: money,
    refundTarget: null,
    refundedAmount: null,
    refundedAt: null,
    attemptCreatedAt: "2026-11-01T09:00:00Z",
    providerOrderCreatedAt: "2026-11-01T09:00:00Z",
    providerOrderCreatedAtEstimated: true,
    updatedAt: "2026-11-01T09:05:00Z",
  },
};

const runRealHandlers = async (options: {
  readonly settings: Settings;
  readonly providers?: Layer.Layer<PreviewExternalProviders>;
  readonly caller?: Caller;
  readonly rows: readonly (readonly (readonly unknown[])[])[];
  readonly use: (
    client: Effect.Success<ReturnType<typeof makeClient>>
  ) => Effect.Effect<Result.Result<unknown, unknown>>;
}) => {
  const caller = options.caller ?? "administrator";
  const database = await makeRecordingWorkspaceDatabase();
  database.setRows([...options.rows, []]);
  const config = observingConfig(options.settings);
  const log = capturedCloudLog();
  const reviewers = Layer.mock(ReviewAccounts)({
    isReviewAccount: () => Effect.succeed(false),
  });
  const host = Layer.mergeAll(
    database.layer,
    config.layer,
    options.providers ?? Layer.empty
  );
  const layer = Layer.mergeAll(
    AdminPaymentsRpcHandlers.pipe(Layer.provide(host)),
    CallerContextLive.pipe(
      Layer.provide(Layer.merge(sessionLayer(caller), reviewers))
    ),
    callerContext
  );
  const result = await Effect.runPromise(
    makeClient().pipe(
      Effect.flatMap(options.use),
      Effect.scoped,
      Effect.provide(Layer.merge(layer, log.layer))
    )
  );
  return {
    result,
    statements: database.statements,
    observedConfigKeys: [...config.observedConfigKeys],
    lines: log.lines,
  };
};

const withForbiddenFetch = async <A>(run: () => Promise<A>) => {
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      () => Promise.reject(new Error("the global fetch must stay unused")),
      { preconnect: globalThis.fetch.preconnect }
    )
  );
  try {
    const result = await run();
    expect(fetchSpy).not.toHaveBeenCalled();
    return result;
  } finally {
    fetchSpy.mockRestore();
  }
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

test("installed host serves local Nexi orders and empty operations without reading Nexi config or calling Nexi", async () => {
  const runtime = runtimeFor(1878, "api");
  const providers = previewExternalProviders({
    binding: bindingFor(runtime),
    role: "api",
    checkoutPayment: "mock",
  });
  const settings = withNexiCredentials(runtimeSettingsFor(runtime));

  await withForbiddenFetch(async () => {
    const listed = await runRealHandlers({
      settings,
      providers,
      rows: [[["synthetic-actor"]], [localNexiOrderRow, localNexiPassOrderRow]],
      use: (client) =>
        Effect.result(
          client("AdminPayments.listOrders", {
            fromTime: "2026-11-01T00:00:00Z",
            maxRecords: 50,
          })
        ),
    });
    expect(successOf(listed.result)).toEqual({
      items: [expectedLocalOnlyOrder, expectedLocalOnlyPassOrder],
      providerAvailable: false,
      truncated: false,
    });
    expect(
      listed.observedConfigKeys.filter((key) => /^NEXI_/.test(key))
    ).toEqual([]);

    const loadedOrder = await runRealHandlers({
      settings,
      providers,
      rows: [[["synthetic-actor"]], [localNexiOrderRow]],
      use: (client) =>
        Effect.result(
          client("AdminPayments.loadOrder", { orderId: nexiOrderId })
        ),
    });
    expect(successOf(loadedOrder.result)).toEqual(expectedLocalOnlyOrder);
    expect(
      loadedOrder.observedConfigKeys.filter((key) => /^NEXI_/.test(key))
    ).toEqual([]);

    const loadedPassOrder = await runRealHandlers({
      settings,
      providers,
      rows: [[["synthetic-actor"]], [localNexiPassOrderRow]],
      use: (client) =>
        Effect.result(
          client("AdminPayments.loadOrder", { orderId: nexiPassOrderId })
        ),
    });
    expect(successOf(loadedPassOrder.result)).toEqual(
      expectedLocalOnlyPassOrder
    );
    expect(
      loadedPassOrder.observedConfigKeys.filter((key) => /^NEXI_/.test(key))
    ).toEqual([]);

    const operations = await runRealHandlers({
      settings,
      providers,
      rows: [[["synthetic-actor"]]],
      use: (client) =>
        Effect.result(
          client("AdminPayments.listOperations", { maxRecords: 50 })
        ),
    });
    expect(successOf(operations.result)).toEqual({
      items: [],
      providerAvailable: false,
      truncated: false,
    });
    expect(operations.statements).toHaveLength(1);
    expect(
      operations.observedConfigKeys.filter((key) => /^NEXI_/.test(key))
    ).toEqual([]);

    const operation = await runRealHandlers({
      settings,
      providers,
      rows: [[["synthetic-actor"]]],
      use: (client) =>
        Effect.result(
          client("AdminPayments.loadOperation", {
            operationId: nexiOperationId,
          })
        ),
    });
    expect(successOf(operation.result)).toEqual({
      operationId: nexiOperationId,
      operation: null,
      providerAvailable: false,
      providerStatus: "unavailable",
      linkedReservationId: null,
      linkedPassId: null,
    });
    expect(operation.statements).toHaveLength(1);
    expect(
      operation.observedConfigKeys.filter((key) => /^NEXI_/.test(key))
    ).toEqual([]);
  });
});

test("installed host preserves administrator permissions on payment reads", async () => {
  const runtime = runtimeFor(1878, "api");
  const providers = previewExternalProviders({
    binding: bindingFor(runtime),
    role: "api",
    checkoutPayment: "mock",
  });
  const settings = withNexiCredentials(runtimeSettingsFor(runtime));

  await withForbiddenFetch(async () => {
    const customer = await runRealHandlers({
      settings,
      providers,
      caller: "customer",
      rows: [[]],
      use: (client) => Effect.result(client("AdminPayments.listOrders", {})),
    });
    expect(customer.result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CallerForbidden" },
    });
    expect(customer.statements).toHaveLength(1);
    expect(customer.observedConfigKeys).toEqual([]);

    const anonymous = await runRealHandlers({
      settings,
      providers,
      caller: "anonymous",
      rows: [[]],
      use: (client) => Effect.result(client("AdminPayments.listOrders", {})),
    });
    expect(anonymous.result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CallerUnauthenticated" },
    });
    expect(anonymous.statements).toEqual([]);
    expect(anonymous.observedConfigKeys).toEqual([]);
  });
});

test("every installed PreviewExternalProviders shape stays local-only even when ambient Nexi credentials are set", async () => {
  const forgedUndefinedProviders: Layer.Layer<PreviewExternalProviders> =
    Reflect.apply(Layer.succeed, undefined, [
      PreviewExternalProviders,
      undefined,
    ]);
  const runtime = runtimeFor(1878, "api");
  const publications: readonly Layer.Layer<never>[] = [
    validTaskPublicationFor(runtime, "api"),
    previewTaskPublication(undefined),
    forgedPublication(undefined),
  ];
  const cases = [
    ...refusedCheckoutProviders(),
    ...publications.map((providers) => ({
      providers,
      settings: runtimeSettingsFor(runtime),
    })),
    {
      settings: runtimeSettingsFor(runtime),
      providers: forgedUndefinedProviders,
    },
  ];

  await withForbiddenFetch(async () => {
    for (const { settings, providers } of cases) {
      const database = await makeRecordingWorkspaceDatabase();
      database.setRows([[localNexiOrderRow], []]);
      const config = observingConfig(withNexiCredentials(settings));
      const orders = await Effect.flatMap(
        PaymentAdministrationService,
        (payments) => payments.loadReservationOrders(reservationId)
      ).pipe(
        Effect.provide(
          paymentAdministrationPerCall.pipe(
            Layer.provide(
              Layer.mergeAll(database.layer, config.layer, providers)
            )
          )
        ),
        Effect.runPromise
      );
      expect(orders).toEqual([expectedLocalOnlyOrder]);
      expect(
        [...config.observedConfigKeys].filter((key) => /^NEXI_/.test(key))
      ).toEqual([]);
    }

    // Either installed service also selects local orders on each call.
    for (const requestProviders of [
      previewExternalProviders({
        binding: bindingFor(runtime),
        role: "api",
        checkoutPayment: "mock",
      }),
      previewExternalProviders(undefined),
      forgedUndefinedProviders,
      ...publications,
    ]) {
      const requestConfig = observingConfig(
        withNexiCredentials(runtimeSettingsFor(runtime))
      );
      const requestDb = await makeRecordingWorkspaceDatabase();
      requestDb.setRows([[localNexiOrderRow], []]);
      const requestBuilt = paymentAdministrationPerCall.pipe(
        Layer.provide(requestDb.layer)
      );
      const requestOrders = await Effect.flatMap(
        PaymentAdministrationService,
        (payments) =>
          payments
            .listOrders({ maxRecords: 10 })
            .pipe(
              Effect.provide(Layer.merge(requestConfig.layer, requestProviders))
            )
      ).pipe(Effect.provide(requestBuilt), Effect.runPromise);
      expect(requestOrders).toEqual({
        items: [expectedLocalOnlyOrder],
        providerAvailable: false,
        truncated: false,
      });
      expect(
        [...requestConfig.observedConfigKeys].filter((key) =>
          /^NEXI_/.test(key)
        )
      ).toEqual([]);
    }
  });
});

test("shared local-only provider selector aligns installed hosts and preserves ordinary layers", async () => {
  const runtime = runtimeFor(1878, "api");
  const providers = previewExternalProviders({
    binding: bindingFor(runtime),
    role: "api",
    checkoutPayment: "mock",
  });
  let ordinaryBuilt = 0;
  const ordinaryLayer = Layer.sync(PaymentAdministrationService, () => {
    ordinaryBuilt += 1;
    return PaymentAdministrationService.of({
      listOrders: () =>
        Effect.succeed({
          items: [administrationOrder],
          providerAvailable: true,
          truncated: false,
        }),
      loadOrder: () => Effect.succeed(administrationOrder),
      listOperations: () =>
        Effect.succeed({
          items: [],
          providerAvailable: true,
          truncated: false,
        }),
      loadOperation: (id) =>
        Effect.succeed({
          operationId: id,
          operation: null,
          providerAvailable: true,
          providerStatus: "not_found",
          linkedReservationId: null,
          linkedPassId: null,
        }),
      loadReservationOrders: () => Effect.succeed([administrationOrder]),
    });
  });

  await withForbiddenFetch(async () => {
    const installedDb = await makeRecordingWorkspaceDatabase();
    installedDb.setRows([[localNexiOrderRow], []]);
    const installedConfig = observingConfig(
      withNexiCredentials(runtimeSettingsFor(runtime))
    );
    const installedResult = await Effect.flatMap(
      PaymentAdministrationService,
      (payments) => payments.listOrders({})
    ).pipe(
      Effect.provide(
        withPreviewLocalPaymentAdministration(ordinaryLayer).pipe(
          Layer.provide(
            Layer.mergeAll(installedDb.layer, installedConfig.layer, providers)
          )
        )
      ),
      Effect.runPromise
    );
    expect(ordinaryBuilt).toBe(0);
    expect(installedResult).toEqual({
      items: [expectedLocalOnlyOrder],
      providerAvailable: false,
      truncated: false,
    });
    expect(
      [...installedConfig.observedConfigKeys].filter((key) =>
        /^NEXI_/.test(key)
      )
    ).toEqual([]);

    const ordinaryDb = await makeRecordingWorkspaceDatabase();
    const ordinaryResult = await Effect.flatMap(
      PaymentAdministrationService,
      (payments) => payments.listOrders({})
    ).pipe(
      Effect.provide(
        withPreviewLocalPaymentAdministration(ordinaryLayer).pipe(
          Layer.provide(ordinaryDb.layer)
        )
      ),
      Effect.runPromise
    );
    expect(ordinaryBuilt).toBe(1);
    expect(ordinaryResult).toEqual({
      items: [administrationOrder],
      providerAvailable: true,
      truncated: false,
    });
  });
});

test("ordinary host starts without Nexi credentials and reads per-call Nexi settings on each call", async () => {
  // Missing Nexi credentials on an ordinary host still allows handlers to start
  // and fails the read as unavailable when called.
  await withForbiddenFetch(async () => {
    const missing = await runRealHandlers({
      settings: { WORKSPACE_DEPLOYMENT_STAGE: "production" },
      rows: [[["synthetic-actor"]]],
      use: (client) => Effect.result(client("AdminPayments.listOrders", {})),
    });
    expect(missing.result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "AdminPaymentsUnavailable" },
    });
    expect(missing.observedConfigKeys).toContain("NEXI_API_ORIGIN");
    expectFailureLogged(
      missing.lines.filter((line) => JSON.parse(line).severity === "ERROR"),
      {
        rpc: "AdminPayments.listOrders",
        answer: "AdminPaymentsUnavailable",
        causes: ["Die", "ConfigError"],
      }
    );
  });

  // When Nexi credentials are configured on an ordinary host, each call reads
  // its active ConfigProvider settings and queries that provider origin.
  const database = await makeRecordingWorkspaceDatabase();
  database.setRows([[], []]);
  const calls: { readonly url: string; readonly apiKey: string | null }[] = [];
  const syntheticFetch: typeof globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      calls.push({
        url: request.url,
        apiKey: request.headers.get("X-API-KEY"),
      });
      return Response.json({ orders: [] });
    },
    { preconnect: globalThis.fetch.preconnect }
  );
  const fetchLayer = Layer.succeed(FetchHttpClient.Fetch, syntheticFetch);
  const built = paymentAdministrationPerCall.pipe(
    Layer.provide(Layer.merge(database.layer, fetchLayer))
  );
  const firstConfig = observingConfig({
    WORKSPACE_DEPLOYMENT_STAGE: "production",
    NEXI_API_ORIGIN: "https://nexi-first.example.test",
    NEXI_API_KEY: "synthetic-first-key",
  });
  const secondConfig = observingConfig({
    WORKSPACE_DEPLOYMENT_STAGE: "preview",
    NEXI_API_ORIGIN: "https://nexi-second.example.test",
    NEXI_API_KEY: "synthetic-second-key",
  });

  const [first, second] = await Effect.gen(function* () {
    const payments = yield* PaymentAdministrationService;
    const a = yield* payments
      .listOrders({ maxRecords: 10 })
      .pipe(Effect.provide(firstConfig.layer));
    const b = yield* payments
      .listOrders({ maxRecords: 10 })
      .pipe(Effect.provide(secondConfig.layer));
    return [a, b] as const;
  }).pipe(Effect.provide(built), Effect.runPromise);

  expect(first).toEqual({
    items: [],
    providerAvailable: true,
    truncated: false,
  });
  expect(second).toEqual({
    items: [],
    providerAvailable: true,
    truncated: false,
  });
  expect(calls).toHaveLength(2);
  expect(calls[0]?.url).toStartWith(
    "https://nexi-first.example.test/api/phoenix-0.0/psp/api/v1/orders"
  );
  expect(calls[0]?.apiKey).toBe("synthetic-first-key");
  expect(calls[1]?.url).toStartWith(
    "https://nexi-second.example.test/api/phoenix-0.0/psp/api/v1/orders"
  );
  expect(calls[1]?.apiKey).toBe("synthetic-second-key");
  expect([...firstConfig.observedConfigKeys]).toContain("NEXI_API_ORIGIN");
  expect([...secondConfig.observedConfigKeys]).toContain("NEXI_API_ORIGIN");
});
