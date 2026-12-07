import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { CacheInvalidation } from "@deskohub/workspace-backend/shared/cache-invalidation";
import { Context, Effect, Layer, Option } from "effect";
import {
  googleInvokerSettings,
  mockWorkerHost,
  schedulerInvoker,
  serveGoogleSigningKeys,
  tasksInvoker,
} from "@/shared/testing/google-oidc.test-utils";
import { QueueMessageSendError, QueuePublisher } from "./queue/queue-publisher";

const nextServer = await import("next/server");
// Outside a Next request, scheduling the telemetry flush would log a warning.
mock.module("next/server", () => ({ ...nextServer, after: () => undefined }));

const cronSecret = "test-cron-secret";
const containerHost = {
  WORKSPACE_RUNTIME_HOST: "container",
  VERCEL_ENV: "production",
  CRON_SECRET: cronSecret,
  ...googleInvokerSettings,
} as const;
const setHost = await mockWorkerHost(containerHost);

const frontendInvalidation = await import(
  "./queue/frontend-invalidation-client"
);
const publish = mock<QueuePublisher["Service"]["publish"]>(() =>
  Effect.succeed("published" as const)
);
mock.module("./queue/frontend-invalidation-client", () => ({
  ...frontendInvalidation,
  CloudTasksInvalidationPublisher: Layer.succeed(QueuePublisher, { publish }),
}));

const { defineWorkspaceCron } = await import("./service-route");

const google = await serveGoogleSigningKeys();
afterAll(() => google.restore());
afterEach(() => {
  setHost(containerHost);
  publish.mockClear();
});

const countingCron = () => {
  let runs = 0;
  const GET = defineWorkspaceCron({
    operation: "test.cron.scheduler",
    failureMessage: "Test job failed",
    run: () =>
      Effect.sync(() => {
        runs += 1;
        return { swept: 1 };
      }),
  });
  return { GET, runs: () => runs };
};

const cronRequest = (authorization?: string) =>
  new Request("https://scheduler-worker.workspace.test/api/cron/test", {
    headers: authorization ? { authorization } : {},
  });

describe("cron routes on a container host", () => {
  test("run for the scheduler invoker's token", async () => {
    const { GET, runs } = countingCron();

    const response = await GET(
      cronRequest(`Bearer ${await google.token(schedulerInvoker)}`)
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ swept: 1 });
    expect(runs()).toBe(1);
  });

  test("reject the cron secret with 401", async () => {
    const { GET, runs } = countingCron();

    const response = await GET(cronRequest(`Bearer ${cronSecret}`));

    expect(response.status).toBe(401);
    expect(runs()).toBe(0);
  });

  test("reject the tasks invoker's token for the scheduler audience with 403", async () => {
    const { GET, runs } = countingCron();

    const response = await GET(
      cronRequest(
        `Bearer ${await google.token(tasksInvoker, { aud: schedulerInvoker.audience })}`
      )
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Forbidden" });
    expect(runs()).toBe(0);
  });

  test("reject the tasks invoker's own token with 401", async () => {
    const { GET, runs } = countingCron();

    const response = await GET(
      cronRequest(`Bearer ${await google.token(tasksInvoker)}`)
    );

    expect(response.status).toBe(401);
    expect(runs()).toBe(0);
  });

  test("reject every request without the scheduler settings", async () => {
    setHost({
      ...containerHost,
      WORKSPACE_SCHEDULER_INVOKER_EMAIL: undefined,
      WORKSPACE_SCHEDULER_AUDIENCE: undefined,
    });
    const { GET, runs } = countingCron();

    const response = await GET(
      cronRequest(`Bearer ${await google.token(schedulerInvoker)}`)
    );

    expect(response.status).toBe(401);
    expect(runs()).toBe(0);
  });

  test("reject an unauthenticated request in development too", async () => {
    setHost({
      ...containerHost,
      VERCEL_ENV: "development",
      CRON_SECRET: undefined,
    });
    const { GET, runs } = countingCron();

    const response = await GET(cronRequest());

    expect(response.status).toBe(401);
    expect(runs()).toBe(0);
  });
});

describe("cron routes on Vercel", () => {
  test("accept the cron secret and refuse a scheduler token", async () => {
    setHost({ ...containerHost, WORKSPACE_RUNTIME_HOST: undefined });
    const { GET, runs } = countingCron();

    const secret = await GET(cronRequest(`Bearer ${cronSecret}`));
    const scheduler = await GET(
      cronRequest(`Bearer ${await google.token(schedulerInvoker)}`)
    );

    expect([secret.status, scheduler.status]).toEqual([200, 401]);
    expect(runs()).toBe(1);
  });
});

test("authenticated hold sweep publishes its replay tags with a request-scoped collector", async () => {
  setHost({
    ...containerHost,
    WORKSPACE_TASKS_PROJECT_ID: "synthetic-project",
  });
  const GET = defineWorkspaceCron({
    operation: "test.cron.holdSweep",
    failureMessage: "Hold sweep failed",
    replayInvalidationTags: frontendInvalidation.reservationInvalidationTags,
    run: () =>
      Effect.serviceOption(CacheInvalidation).pipe(
        Effect.map((collector) => ({ collecting: Option.isSome(collector) }))
      ),
  });
  const response = await GET(
    cronRequest(`Bearer ${await google.token(schedulerInvoker)}`)
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ collecting: true });
  expect(publish).toHaveBeenCalledWith(
    expect.objectContaining({
      topic: "workspace-cache-invalidation",
      message: { tags: frontendInvalidation.reservationInvalidationTags },
    })
  );
});

const settleOnce = () => {
  let settled = false;
  return Effect.fnUntraced(function* () {
    if (settled) {
      return { settled: 0 };
    }
    settled = true;
    const cache = yield* CacheInvalidation;
    yield* cache.invalidate(frontendInvalidation.reservationInvalidationTags);
    return { settled: 1 };
  });
};

const runPassPurchaseReconciliation = settleOnce();
const settleDue = settleOnce();

class TestWithdrawalService extends Context.Service<
  TestWithdrawalService,
  { readonly settleDue: typeof settleDue }
>()("test/WithdrawalService") {
  static readonly Live = Layer.succeed(this, { settleDue });
}

mock.module("@/features/passes/backend/pass-purchase-reconciliation", () => ({
  runPassPurchaseReconciliation,
}));
mock.module("@/features/withdrawal/backend/withdrawal.service", () => ({
  WithdrawalService: TestWithdrawalService,
}));

const { GET: passPurchaseSweep } = await import(
  "@/app/api/cron/workspace/pass-purchases/route"
);
const { GET: withdrawalSweep } = await import(
  "@/app/api/cron/workspace/contract-withdrawals/route"
);

test.each([
  { name: "Pass-purchase reconciliation", get: passPurchaseSweep },
  { name: "Withdrawal settlement", get: withdrawalSweep },
])(
  "$name republishes reservation tags after enqueue fails",
  async ({ get }) => {
    setHost({
      ...containerHost,
      WORKSPACE_TASKS_PROJECT_ID: "synthetic-project",
    });
    publish.mockImplementationOnce(({ topic }) =>
      Effect.fail(new QueueMessageSendError({ topic }))
    );
    const authorization = `Bearer ${await google.token(schedulerInvoker)}`;
    expect((await get(cronRequest(authorization))).status).toBe(500);

    const retry = await get(cronRequest(authorization));
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ settled: 0 });
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenLastCalledWith(
      expect.objectContaining({
        topic: "workspace-cache-invalidation",
        message: { tags: frontendInvalidation.reservationInvalidationTags },
      })
    );
  }
);
