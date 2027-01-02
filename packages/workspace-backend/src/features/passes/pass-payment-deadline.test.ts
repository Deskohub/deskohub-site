import { beforeEach, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import {
  layerCallerContextClient,
  PassesCheckoutRpcs,
} from "@deskohub/workspace-rpc";
import { workspaceCacheTags } from "@deskohub/workspace-rpc/cache-tags";
import {
  Clock,
  Data,
  type Duration,
  Effect,
  Fiber,
  Layer,
  Option,
} from "effect";
import { RpcTest } from "effect/rpc";
import { TestClock } from "effect/testing";
import { WorkspaceDatabase } from "../../db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import {
  makeRecordingWorkspaceDatabase,
  makeTestDatabaseClient,
} from "../../db/recording-database.test-utils";
import {
  QueueMessageSendError,
  QueuePublisher,
} from "../../shared/backend/queue/queue-publisher";
import { previewExternalProviders } from "../../shared/preview-external-providers";
import { makePreviewHarness } from "../../shared/preview-external-providers.test-utils";
import { ordinaryHostStatement } from "../../shared/preview-host-markers.test-utils";
import {
  bindingFor,
  configured,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
} from "../../shared/preview-runtime.test-utils";
import { workspaceHost } from "../../shared/workspace-host";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import {
  RequireCustomerLive,
  WorkspaceSessionAuthority,
} from "../account/auth/rpc-session";
import { OrderPaymentHandlers } from "../checkout/backend/payment/order-payment-handlers.service";
import { onlyReleased } from "../feature-flags/backend/fixed-release-switches.test-utils";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";

/** When the shortest caller, a preview's website, gives up on a call. */
const callerGivesUpAfter = 25;

const orderId = orderIdSchema.make("72823c14-d2de-4a19-94ec-8b70ad590242");

class DeliveryFailed extends Data.TaggedError("DeliveryFailed") {}

/** Work that never ends, and needs seconds to clean up when interrupted. */
const stuckWithSlowRollback = Effect.never.pipe(
  Effect.onInterrupt(() => Effect.sleep("7 seconds"))
);

const delivered: string[] = [];
let delivery: Effect.Effect<void, DeliveryFailed> = Effect.void;
const fulfillment = await import("./backend/pass-purchase-fulfillment");
mock.module("./backend/pass-purchase-fulfillment", () => ({
  ...fulfillment,
  makePassPurchaseFulfillment: Effect.succeed((id: string) =>
    Effect.suspend(() => {
      delivered.push(id);
      return delivery;
    })
  ),
}));

let paymentCheck: Duration.Input = 0;
const status = await import("./backend/entry-pack-status");
mock.module("./backend/entry-pack-status", () => ({
  ...status,
  // A payment check that finds the order paid hands it to its real handler.
  loadEntryPackStatus: (id: typeof orderId) =>
    Effect.gen(function* () {
      yield* Effect.sleep(paymentCheck);
      const { byKind } = yield* OrderPaymentHandlers;
      yield* byKind["pass-purchase"]?.scheduleFulfillment({
        orderId: id,
      }) ?? Effect.die("No pass handler");
      return { status: "not_found" } as const;
    }),
}));

const { PassesCheckoutRpcHandlers } = await import(
  "./passes-checkout-rpc-handlers"
);

beforeEach(() => {
  delivered.length = 0;
  delivery = Effect.void;
  paymentCheck = 0;
});

const settings: Settings = {
  WORKSPACE_PUBLIC_ORIGIN: "https://workspace.example.test",
  CHECKOUT_PAY_STATE_KEYS: `k1:${Buffer.alloc(32, 1).toString("base64url")}`,
};

const ordinaryHost = Layer.merge(
  ordinaryHostStatement,
  configured({
    ...settings,
    WORKSPACE_DEPLOYMENT_STAGE: "preview",
    DOTYPOS_API_URL: "https://dotypos.test.invalid/v2",
    DOTYPOS_BRANCH_ID: "1",
    DOTYPOS_CLIENT_ID: "client",
    DOTYPOS_CLIENT_SECRET: "client-secret",
    DOTYPOS_CLOUD_ID: "2",
    DOTYPOS_EMPLOYEE_ID: "3",
    DOTYPOS_REFRESH_TOKEN: "refresh-token",
    GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL: "synthetic-calendar",
    GOOGLE_CALENDAR_PRIVATE_KEY: "synthetic-key",
    GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID: "synthetic-limitations",
    GOOGLE_CALENDAR_SALES_ID: "synthetic-sales",
  })
);

const runtime = runtimeFor(2382, "api");
const { calendar, calendarResources, dotypos } = makePreviewHarness("deadline");
const installedPreview = Layer.mergeAll(
  workspaceHost("installed-preview"),
  configured({ ...settings, ...runtimeSettingsFor(runtime) }),
  previewExternalProviders({
    role: "api",
    binding: bindingFor(runtime),
    checkoutPayment: "mock",
    calendar,
    calendarResources,
    dotypos,
  })
);

/** The paid order, as the request reads it while the worker delivers it. */
const makeOrderRow = async () => {
  let fulfillmentState = "not_started";
  const { layer } = await makeRecordingWorkspaceDatabase(() => [
    ["unlimited", "paid", fulfillmentState],
  ]);
  return {
    layer,
    deliver: Effect.sync(() => {
      fulfillmentState = "awaiting_delivery";
    }),
  };
};

/** A turn of the real event loop, for the promises between two sleeps. */
const turn = Effect.promise(() => new Promise((done) => setTimeout(done)));

/**
 * Asks for the status of a pass whose payment the request finds paid, through
 * the real caller middleware and handlers, and returns what the caller has
 * after each second until it gives up.
 */
const returnFromPayment = ({
  host = ordinaryHost,
  database,
  sessionLookup = 0,
  publish,
}: {
  readonly host?: typeof ordinaryHost | typeof installedPreview;
  readonly database: Layer.Layer<WorkspaceDatabase>;
  readonly sessionLookup?: Duration.Input;
  readonly publish: QueuePublisher["Service"]["publish"];
}) => {
  const program = Effect.gen(function* () {
    const withTestClock = Effect.runPromiseWith(yield* Effect.context());
    const authority = Layer.succeed(WorkspaceSessionAuthority, {
      getSession: () =>
        withTestClock(
          Effect.as(Effect.sleep(sessionLookup), {
            user: {
              id: "synthetic-pass-buyer",
              email: testEmailAddress("pass-payment-deadline"),
              emailVerified: true,
              name: "Synthetic Buyer",
              createdAt: new Date(0),
              updatedAt: new Date(0),
            },
          })
        ),
    });
    const started = yield* Clock.currentTimeMillis;
    const request = yield* RpcTest.makeClient(PassesCheckoutRpcs, {
      flatten: true,
    }).pipe(
      Effect.flatMap((rpc) =>
        rpc("PassesCheckout.refreshPurchaseStatus", {
          orderId,
          viewer: "site",
          provider: host === ordinaryHost ? "nexi" : "mock",
        })
      ),
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          PassesCheckoutRpcHandlers,
          CallerContextLive,
          RequireCustomerLive,
          onlyReleased("cowork_passes"),
          layerCallerContextClient({
            correlationId: crypto.randomUUID(),
            locale: "en-US",
            clientAddress: Option.none(),
            userAgent: Option.none(),
            cookie: "__Secure-better-auth.session_token=synthetic",
          })
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              host,
              authority,
              database,
              Layer.mock(ReviewAccounts, {
                isReviewAccount: () => Effect.succeed(false),
              }),
              // Any use of a lock in the request crashes it.
              Layer.mock(WorkspaceDatabaseAdvisoryLock, {}),
              Layer.succeed(QueuePublisher, { publish })
            )
          )
        )
      ),
      Effect.flatMap((answer) =>
        Effect.map(Clock.currentTimeMillis, (now) => ({
          answer,
          seconds: (now - started) / 1000,
        }))
      ),
      Effect.forkChild
    );
    yield* turn;
    for (let step = 0; step < callerGivesUpAfter * 4; step++) {
      yield* TestClock.adjust("250 millis");
      yield* turn;
    }
    const exit = request.pollUnsafe();
    if (exit === undefined) {
      yield* Effect.forkDetach(Fiber.interrupt(request));
      return "no answer" as const;
    }
    return yield* exit;
  });
  return Effect.runPromise(program.pipe(Effect.provide(TestClock.layer())));
};

const queued: string[] = [];
beforeEach(() => {
  queued.length = 0;
});
const queueing =
  (
    after: Effect.Effect<void> = Effect.void
  ): QueuePublisher["Service"]["publish"] =>
  ({ topic }) =>
    Effect.sync(() => {
      queued.push(topic);
    }).pipe(
      Effect.andThen(Effect.forkDetach(after)),
      Effect.as("published" as const)
    );

test("the answer comes as soon as the worker has delivered the pass", async () => {
  const order = await makeOrderRow();
  const result = await returnFromPayment({
    database: order.layer,
    publish: queueing(Effect.andThen(Effect.sleep("3 seconds"), order.deliver)),
  });
  expect(result).toMatchObject({
    answer: {
      result: { fulfillments: [orderId] },
      // The next page must read the days the worker confirmed.
      invalidated: [workspaceCacheTags.reservationRecords],
    },
  });
  if (result === "no answer") throw new Error(result);
  expect(result.seconds).toBeWithin(3, 5);
  expect(queued).toEqual(["workspace-paid-fulfillment"]);
  expect(delivered).toEqual([]);
});

test.each([
  ["a stalled queue", () => Effect.never],
  ["a stalled queue that closes slowly", () => stuckWithSlowRollback],
] as const)(
  "a slow payment check and %s still get an answer",
  async (_, publish) => {
    const order = await makeOrderRow();
    paymentCheck = "18 seconds";
    expect(
      await returnFromPayment({ database: order.layer, publish })
    ).toMatchObject({ answer: { result: { fulfillments: [orderId] } } });
    expect(delivered).toEqual([]);
  }
);

test("a queue that is down leaves the pass to the scheduled job without a wait", async () => {
  const order = await makeOrderRow();
  const result = await returnFromPayment({
    database: order.layer,
    publish: () =>
      Effect.fail(
        new QueueMessageSendError({ topic: "workspace-paid-fulfillment" })
      ),
  });
  if (result === "no answer") throw new Error(result);
  expect(result.seconds).toBeLessThan(2);
  expect(delivered).toEqual([]);
});

test("a payment check that used up the request still queues the delivery", async () => {
  const order = await makeOrderRow();
  paymentCheck = "21 seconds";
  expect(
    await returnFromPayment({ database: order.layer, publish: queueing() })
  ).toMatchObject({ answer: { result: { fulfillments: [orderId] } } });
  expect(queued).toEqual(["workspace-paid-fulfillment"]);
});

test("a slow session lookup counts against the same time", async () => {
  const order = await makeOrderRow();
  paymentCheck = "11 seconds";
  expect(
    await returnFromPayment({
      database: order.layer,
      sessionLookup: "7 seconds",
      publish: queueing(),
    })
  ).toMatchObject({ answer: { result: { fulfillments: [orderId] } } });
});

test("a database that stalls while the request waits, and closes slowly, does not hold the answer", async () => {
  const database = Layer.effect(
    WorkspaceDatabase,
    Effect.map(
      makeTestDatabaseClient(stuckWithSlowRollback),
      WorkspaceDatabase.make
    )
  );
  expect(
    await returnFromPayment({ database, publish: queueing() })
  ).toMatchObject({ answer: { result: { fulfillments: [orderId] } } });
});

test.each([
  ["never ends and rolls back slowly", stuckWithSlowRollback],
  ["fails", Effect.fail(new DeliveryFailed())],
] as const)(
  "an installed preview answers although its own delivery %s",
  async (_, stuck) => {
    const order = await makeOrderRow();
    delivery = stuck;
    expect(
      await returnFromPayment({
        host: installedPreview,
        database: order.layer,
        sessionLookup: "7 seconds",
        publish: queueing(),
      })
    ).toMatchObject({ answer: { result: { fulfillments: [] } } });
    expect(delivered).toEqual([orderId]);
    expect(queued).toEqual([]);
  }
);
