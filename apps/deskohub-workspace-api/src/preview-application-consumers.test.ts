import { expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import type { PaidFulfillmentProgress } from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/fulfillment-ledger.repository";
import { previewQueueDeliveryLimit } from "@deskohub/workspace-backend/shared/backend/queue/queue-consumer";
import { previewQueueTopics } from "@deskohub/workspace-cloud-run/preview-environment";
import { sha256Hex } from "@deskohub/workspace-cloud-run/sha256";
import { ConfigProvider, Effect, Layer } from "effect";
import { FetchHttpClient, HttpRouter } from "effect/http";
import {
  type PreviewApplicationConsumerDependencies,
  previewApplicationConsumers,
} from "./preview-application-consumers";
import { makeSyntheticDependencies } from "./preview-application-consumers.test-utils";
import type { PreviewCacheTaskTransport } from "./preview-cache-task";
import {
  envFor,
  foreignSigner,
  inputFor,
  own,
  sibling,
  signer,
  taskRequest,
  tokenFor,
} from "./preview-queue-task.test-utils";
import { previewTaskWorker } from "./preview-task-worker";

const unitTopic = "workspace-email-automation-unit";
const paidTopic = "workspace-paid-fulfillment";
const recoveryTopic = "workspace-late-payment-recovery";
const holdCleanupTopic = "workspace-reservation-hold-cleanup";
const cacheTopic = "workspace-cache-invalidation";

const ordinaryTopics = previewQueueTopics.filter(
  (topic) => topic !== cacheTopic
);

const origin = "https://workspace-synthetic-1878.vercel.app";
const unitId = "00000000-0000-4000-8000-000000000001";
const orderId = "00000000-0000-4000-8000-000000000002";
const attemptId = "attempt-synthetic-1";
const holdOrderId = "00000000-0000-4000-8000-000000000003";

const pendingFailedProgress: PaidFulfillmentProgress = {
  paymentState: "paid",
  reservationState: "held",
  fulfillmentState: "failed",
  latePaymentRecoveryState: null,
  withdrawn: false,
};

const cancelledProgress: PaidFulfillmentProgress = {
  paymentState: "paid",
  reservationState: "cancelled",
  fulfillmentState: "failed",
  latePaymentRecoveryState: null,
  withdrawn: false,
};

const holdCleanupPayload = (options?: {
  readonly holdExpiresAt?: Temporal.Instant;
  readonly cleanupDeadline?: Temporal.Instant;
}) => {
  const holdExpiresAt =
    options?.holdExpiresAt ?? Temporal.Now.instant().subtract({ minutes: 5 });
  const cleanupDeadline =
    options?.cleanupDeadline ?? Temporal.Now.instant().add({ hours: 1 });
  return {
    schemaVersion: 1,
    orderId: holdOrderId,
    reservationHoldExpiresAtIso: holdExpiresAt.toString(),
    cleanupDeadlineIso: cleanupDeadline.toString(),
  };
};

const workerInput = () => ({
  ...inputFor(),
  deployment: { id: own.deploymentId, origin },
  env: {
    ...envFor(own),
    WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256: sha256Hex(origin),
  },
});

const workerTransport = (): PreviewCacheTaskTransport => ({
  keys: async () => signer.publicKey,
  mintIdToken: () => Effect.die("unexpected mint"),
  send: () => Effect.die("unexpected callback"),
});

const mountWorker = (dependencies: PreviewApplicationConsumerDependencies) =>
  HttpRouter.toWebHandler(
    previewTaskWorker(
      workerInput(),
      workerTransport(),
      previewApplicationConsumers(dependencies)
    ),
    { disableLogger: true }
  );

test("builds only the four frozen ordinary preview consumers and rejects malformed dependency objects", () => {
  const { dependencies } = makeSyntheticDependencies();
  const mutable = { ...dependencies };
  const consumers = previewApplicationConsumers(mutable);

  expect(Object.isFrozen(consumers)).toBe(true);
  expect(Reflect.ownKeys(consumers).sort()).toEqual([...ordinaryTopics].sort());
  expect(Object.hasOwn(consumers, cacheTopic)).toBe(false);
  expect(Object.hasOwn(consumers, "workspace-email-campaign-send")).toBe(false);
  expect(Object.hasOwn(consumers, "workspace-fio-account-poll")).toBe(false);

  for (const topic of ordinaryTopics) {
    const descriptor = Object.getOwnPropertyDescriptor(consumers, topic);
    expect(descriptor?.enumerable).toBe(true);
    expect(typeof descriptor?.value).toBe("function");
  }

  // Mutating the input object after construction has no effect.
  Reflect.deleteProperty(mutable, "paidFulfillment");
  expect(typeof consumers[paidTopic]).toBe("function");

  const invalidCases: readonly unknown[] = [
    undefined,
    null,
    {},
    { ...dependencies, emailAutomationUnit: undefined },
    { ...dependencies, paidFulfillment: "not-a-function" },
    { ...dependencies, latePaymentRecovery: {} },
    { ...dependencies, reservationHoldCleanup: null },
    { ...dependencies, cacheInvalidation: Layer.empty },
    { ...dependencies, emailCampaignSend: dependencies.emailAutomationUnit },
    {
      ...dependencies,
      [cacheTopic]: dependencies.paidFulfillment,
    },
    Object.defineProperty({ ...dependencies }, "paidFulfillment", {
      enumerable: true,
      get: () => dependencies.paidFulfillment,
    }),
  ];

  for (const invalid of invalidCases) {
    expect(() =>
      previewApplicationConsumers(
        invalid as PreviewApplicationConsumerDependencies
      )
    ).toThrow(TypeError);
  }
});

test("ordinary application payloads reach their own services, with no cache access for automation", async () => {
  const { dependencies, state } = makeSyntheticDependencies();
  const worker = mountWorker(dependencies);
  try {
    for (const [topic, message] of [
      [unitTopic, { unitId }],
      [paidTopic, { orderId }],
      [recoveryTopic, { paymentAttemptId: attemptId }],
      [holdCleanupTopic, holdCleanupPayload()],
    ] as const) {
      const response = await worker.handler(
        taskRequest(topic, {
          headers: { "x-cloudtasks-taskretrycount": "0" },
          body: JSON.stringify(message),
        })
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "handled" });
    }
    expect(state.units).toEqual([unitId]);
    expect(state.unitSawCache).toEqual([false]);
    expect(state.paidRuns).toEqual([orderId]);
    expect(state.paidLookups).toEqual([orderId]);
    expect(state.recoveries).toEqual([attemptId]);
    expect(state.holdCleanups).toEqual([holdOrderId]);
  } finally {
    await worker.dispose();
  }
});

test("acknowledges undecodable and schema-invalid payloads without calling any feature dependency", async () => {
  const { dependencies, state } = makeSyntheticDependencies();
  const worker = mountWorker(dependencies);
  try {
    const cases: readonly [string, readonly string[]][] = [
      [unitTopic, ["not json", JSON.stringify({ unitId: 7 })]],
      [paidTopic, ["not json", JSON.stringify({ orderId: "" })]],
      [recoveryTopic, ["not json", JSON.stringify({ paymentAttemptId: "" })]],
      [holdCleanupTopic, ["not json", JSON.stringify({ schemaVersion: 2 })]],
    ];

    for (const [topic, bodies] of cases) {
      for (const body of bodies) {
        const response = await worker.handler(taskRequest(topic, { body }));
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ status: "invalid" });
      }
    }

    expect(state.units).toEqual([]);
    expect(state.paidRuns).toEqual([]);
    expect(state.recoveries).toEqual([]);
    expect(state.holdCleanups).toEqual([]);
  } finally {
    await worker.dispose();
  }
});

test("preserves paid-fulfillment redelivery classification and preview delivery limit", async () => {
  const limitRetryHeader = String(previewQueueDeliveryLimit - 1);

  const pending = makeSyntheticDependencies({
    paidRunFail: true,
    paidProgress: pendingFailedProgress,
  });
  const pendingWorker = mountWorker(pending.dependencies);
  try {
    const first = await pendingWorker.handler(
      taskRequest(paidTopic, {
        headers: { "x-cloudtasks-taskretrycount": "0" },
        body: JSON.stringify({ orderId }),
      })
    );
    expect(first.status).toBe(500);

    const atLimit = await pendingWorker.handler(
      taskRequest(paidTopic, {
        headers: { "x-cloudtasks-taskretrycount": limitRetryHeader },
        body: JSON.stringify({ orderId }),
      })
    );
    expect(atLimit.status).toBe(200);
    expect(await atLimit.json()).toEqual({ status: "acknowledged" });
  } finally {
    await pendingWorker.dispose();
  }
});

test.each([
  ["cancelled", cancelledProgress],
  [
    "withdrawn",
    {
      ...pendingFailedProgress,
      reservationState: "confirmed",
      withdrawn: true,
    },
  ],
] as const)(
  "acknowledges a failed paid delivery for a %s reservation immediately",
  async (_, paidProgress) => {
    const settledFailure = makeSyntheticDependencies({
      paidRunFail: true,
      paidProgress,
    });
    const settledWorker = mountWorker(settledFailure.dependencies);
    try {
      const first = await settledWorker.handler(
        taskRequest(paidTopic, {
          headers: { "x-cloudtasks-taskretrycount": "0" },
          body: JSON.stringify({ orderId }),
        })
      );
      expect(first.status).toBe(200);
      expect(settledFailure.state.paidLookups).toEqual([orderId]);
      expect(await first.json()).toEqual({ status: "acknowledged" });
    } finally {
      await settledWorker.dispose();
    }
  }
);

test("preserves hold-cleanup deadline acknowledgement, deferral retries, and worker auth/routing guards", async () => {
  const limitRetryHeader = String(previewQueueDeliveryLimit - 1);

  // Past-deadline deliveries acknowledge without even building the cleanup layer.
  const pastDeadline = makeSyntheticDependencies({ holdOutcome: "die-layer" });
  const pastWorker = mountWorker(pastDeadline.dependencies);
  try {
    const response = await pastWorker.handler(
      taskRequest(holdCleanupTopic, {
        headers: { "x-cloudtasks-taskretrycount": "0" },
        body: JSON.stringify(
          holdCleanupPayload({
            holdExpiresAt: Temporal.Now.instant().subtract({ hours: 2 }),
            cleanupDeadline: Temporal.Now.instant().subtract({ minutes: 1 }),
          })
        ),
      })
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "handled" });
    expect(pastDeadline.state.holdLayerBuilds).toEqual([]);
  } finally {
    await pastWorker.dispose();
  }

  // Deferred cleanups and unit/recovery failures retry first and stop at the preview limit.
  const failing = makeSyntheticDependencies({
    unitFail: true,
    recoveryFail: true,
    holdOutcome: "in-progress",
  });
  const failingWorker = mountWorker(failing.dependencies);
  try {
    const payloads: readonly [string, string][] = [
      [unitTopic, JSON.stringify({ unitId })],
      [recoveryTopic, JSON.stringify({ paymentAttemptId: attemptId })],
      [holdCleanupTopic, JSON.stringify(holdCleanupPayload())],
    ];
    for (const [topic, body] of payloads) {
      const first = await failingWorker.handler(
        taskRequest(topic, {
          headers: { "x-cloudtasks-taskretrycount": "0" },
          body,
        })
      );
      expect(first.status).toBe(500);

      const atLimit = await failingWorker.handler(
        taskRequest(topic, {
          headers: { "x-cloudtasks-taskretrycount": limitRetryHeader },
          body,
        })
      );
      expect(atLimit.status).toBe(200);
      expect(await atLimit.json()).toEqual({ status: "acknowledged" });
    }

    // Wrong PR routing (503) and wrong signer (401) stop before running consumers.
    const countsBefore = {
      units: failing.state.units.length,
      recoveries: failing.state.recoveries.length,
    };
    expect(
      (
        await failingWorker.handler(
          taskRequest(unitTopic, {
            expected: sibling,
            body: JSON.stringify({ unitId }),
          })
        )
      ).status
    ).toBe(503);
    expect(
      (
        await failingWorker.handler(
          taskRequest(recoveryTopic, {
            headers: {
              authorization: `Bearer ${await tokenFor({}, { key: foreignSigner.privateKey })}`,
            },
            body: JSON.stringify({ paymentAttemptId: attemptId }),
          })
        )
      ).status
    ).toBe(401);
    expect(failing.state.units).toHaveLength(countsBefore.units);
    expect(failing.state.recoveries).toHaveLength(countsBefore.recoveries);
  } finally {
    await failingWorker.dispose();
  }
});

test("worker writes without a preview publisher never reach the ambient environment", async () => {
  const isolated = makeSyntheticDependencies({
    invalidateOnWrite: true,
  });
  const ambientFetchCalls: string[] = [];
  const ambientFetch = Object.assign(
    async (input: string | URL | Request) => {
      ambientFetchCalls.push(String(input));
      return new Response(null, { status: 500 });
    },
    { preconnect: globalThis.fetch.preconnect }
  );
  const ambientConfig = ConfigProvider.layer(
    ConfigProvider.fromEnvRecord({
      K_SERVICE: "workspace-tasks-production",
      WORKSPACE_TASKS_PROJECT_ID: "other-project",
      WORKSPACE_TASKS_LOCATION: "europe-west1",
      WORKSPACE_TASKS_AUDIENCE: "https://other.run.app",
      WORKSPACE_TASKS_INVOKER_EMAIL: testEmailAddress(
        "unrelated-tasks-invoker"
      ),
    })
  );
  const isolatedWorker = HttpRouter.toWebHandler(
    previewTaskWorker(
      workerInput(),
      workerTransport(),
      previewApplicationConsumers(isolated.dependencies)
    ).pipe(
      HttpRouter.provideRequest(
        Layer.merge(
          ambientConfig,
          Layer.succeed(FetchHttpClient.Fetch, ambientFetch)
        )
      )
    ),
    { disableLogger: true }
  );

  try {
    for (const [topic, body] of [
      [paidTopic, JSON.stringify({ orderId })],
      [recoveryTopic, JSON.stringify({ paymentAttemptId: attemptId })],
      [holdCleanupTopic, JSON.stringify(holdCleanupPayload())],
    ] as const) {
      const response = await isolatedWorker.handler(
        taskRequest(topic, {
          headers: { "x-cloudtasks-taskretrycount": "0" },
          body,
        })
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "handled" });
    }
    expect(isolated.state.paidRuns).toEqual([orderId]);
    expect(isolated.state.recoveries).toEqual([attemptId]);
    expect(isolated.state.holdCleanups).toEqual([holdOrderId]);
    expect(ambientFetchCalls).toEqual([]);
  } finally {
    await isolatedWorker.dispose();
  }
});
