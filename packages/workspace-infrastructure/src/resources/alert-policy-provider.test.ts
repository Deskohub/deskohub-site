import { describe, expect, test } from "bun:test";
import { Credentials, GcpEnvironment } from "@alchemy.run/gcp";
import * as Monitoring from "@alchemy.run/gcp/Monitoring";
import { AlchemyContextLive } from "alchemy/AlchemyContext";
import { provideFreshArtifactStore } from "alchemy/Artifacts";
import { CredentialsStoreLive } from "alchemy/Auth/Credentials";
import { ProfileStoreLive } from "alchemy/Auth/Profile";
import { AuthProvidersLive } from "alchemy/Auth/Registry";
import { layerNonInteractive } from "alchemy/Interaction";
import { type ProviderService, tryFindProviderByType } from "alchemy/Provider";
import * as Stack from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { PlatformServices } from "alchemy/Util/PlatformServices";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import workspaceStack from "../../alchemy.run";
import {
  AlertPolicyMetricNotVisible,
  alertPolicyProviders,
  defaultLogMetricVisibilityPolicy,
  isPendingLogMetricNotFound,
  withLogMetricVisibilityRetry,
} from "./alert-policy-provider";

const project = "deskohub-workspace-sandbox";
const region = "europe-west1";
const accessToken = "synthetic-access-token";
const policyId = "1234567890";
const policyName = `projects/${project}/alertPolicies/${policyId}`;
const alertLogicalId = "DotyposRequestVolumeAlert";
const metricType = "logging.googleapis.com/user/workspace_dotypos_requests";

const pendingMetricMessage = (type = metricType) =>
  `Cannot find metric(s) that match type "${type}". If a metric was created recently, it could take up to 10 minutes to become available.`;

const pendingMetricNotFound = (type = metricType) => ({
  status: 404,
  body: {
    error: {
      code: 404,
      message: pendingMetricMessage(type),
      status: "NOT_FOUND",
    },
  },
});

const alertProps: Monitoring.AlertPolicyProps = {
  displayName: "Workspace sandbox: Dotypos request volume near limit",
  severity: "WARNING",
  combiner: "OR",
  enabled: true,
  notificationChannels: [`projects/${project}/notificationChannels/1`],
  conditions: [
    {
      displayName: "At least 120 Dotypos requests in 30 minutes",
      conditionThreshold: {
        filter: `resource.type = "cloud_run_revision" AND metric.type = "${metricType}"`,
        comparison: "COMPARISON_GT",
        thresholdValue: 119,
        duration: "0s",
      },
    },
  ],
};

const apiAlertPolicy = (
  overrides: Partial<{
    readonly displayName: string;
    readonly conditions: Monitoring.AlertPolicyProps["conditions"];
  }> = {}
) => ({
  name: policyName,
  displayName: overrides.displayName ?? alertProps.displayName,
  combiner: alertProps.combiner,
  enabled: true,
  severity: alertProps.severity,
  notificationChannels: alertProps.notificationChannels,
  conditions: (overrides.conditions ?? alertProps.conditions).map(
    (condition, index) => ({
      ...condition,
      name: `${policyName}/conditions/${index + 1}`,
    })
  ),
  userLabels: {
    "alchemy-stack": "deskohubworkspace",
    "alchemy-stage": "sandbox",
    "alchemy-id": "dotyposrequestvolumealert",
  },
});

interface FakeAnswer {
  readonly status: number;
  readonly body?: unknown;
}

interface RecordedCall {
  readonly method: string;
  readonly pathname: string;
}

/**
 * Answers Cloud Monitoring REST requests from queues keyed by
 * `METHOD /v3/...`, repeating the last answer in each queue.
 */
const fakeMonitoring = (script: Record<string, ReadonlyArray<FakeAnswer>>) => {
  const calls: RecordedCall[] = [];
  const queues = new Map(
    Object.entries(script).map(([key, answers]) => [key, [...answers]])
  );
  const client = HttpClient.make((request, url) => {
    const key = `${request.method} ${url.pathname}`;
    calls.push({ method: request.method, pathname: url.pathname });
    const queue = queues.get(key) ?? [];
    const answer: FakeAnswer = (queue.length > 1
      ? queue.shift()
      : queue[0]) ?? {
      status: 599,
      body: { error: { code: 599, message: `unscripted ${key}` } },
    };
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(
          answer.body === undefined ? "" : JSON.stringify(answer.body),
          {
            status: answer.status,
            headers: { "content-type": "application/json" },
          }
        )
      )
    );
  });
  return { calls, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

const fakeCredentials = Layer.succeed(
  Credentials,
  Effect.succeed({
    accessToken: Redacted.make(accessToken),
    project,
  })
);

const fakeEnvironment = Layer.succeed(
  GcpEnvironment,
  Effect.succeed({
    accessToken: Redacted.make(accessToken),
    project,
    region,
  })
);

const testStack = {
  name: "DeskohubWorkspace",
  stage: "sandbox",
  resources: {},
  bindings: {},
  actions: {},
};

const session = { note: () => Effect.void };

const reconcileInput = (
  output: Monitoring.AlertPolicy["Attributes"] | undefined = undefined,
  olds: Monitoring.AlertPolicyProps | undefined = undefined,
  news: Monitoring.AlertPolicyProps = alertProps
) => ({
  id: alertLogicalId,
  fqn: alertLogicalId,
  instanceId: "inst-1",
  news,
  olds,
  output,
  session,
  bindings: [],
});

const existingAttributes: Monitoring.AlertPolicy["Attributes"] = {
  name: policyName,
  alertPolicyId: policyId,
  project,
  displayName: alertProps.displayName,
  combiner: alertProps.combiner,
  conditions: [
    {
      displayName: "Old metric condition",
      name: `${policyName}/conditions/1`,
      conditionThreshold: {
        filter:
          'resource.type = "cloud_run_revision" AND metric.type = "logging.googleapis.com/user/older_metric"',
        comparison: "COMPARISON_GT",
        thresholdValue: 10,
        duration: "0s",
      },
    },
  ],
  notificationChannels: alertProps.notificationChannels ?? [],
  documentation: undefined,
  enabled: true,
  severity: alertProps.severity,
  alertStrategy: undefined,
  labels: {},
};

const runWithClock = async <A, E>(
  fake: ReturnType<typeof fakeMonitoring>,
  program: (
    provider: ProviderService<Monitoring.AlertPolicy>
  ) => Effect.Effect<A, E>
) => {
  const logs: string[] = [];
  const capture = Logger.make(({ message }) => {
    logs.push(Array.isArray(message) ? message.join(" ") : String(message));
  });
  const baseEnv = Layer.mergeAll(fakeCredentials, fakeEnvironment, fake.layer);
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const provider = yield* tryFindProviderByType<Monitoring.AlertPolicy>(
        Monitoring.AlertPolicy.Type
      );
      if (Option.isNone(provider)) {
        throw new Error("expected the alert policy provider");
      }
      return yield* program(provider.value);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          alertPolicyProviders.pipe(Layer.provide(baseEnv)),
          baseEnv,
          TestClock.layer(),
          Logger.layer([capture])
        )
      ),
      Effect.provideService(Stage, "sandbox"),
      Effect.provideService(Stack.Stack, testStack)
    )
  );
  return { result, logs };
};

const failureError = <A, E>(exit: Exit.Exit<A, E>): E => {
  if (Exit.isSuccess(exit)) {
    throw new Error("expected failure, got success");
  }
  const reason = exit.cause.reasons.find((item) => item._tag === "Fail");
  if (reason === undefined) {
    throw new Error(`expected Fail cause, got ${Cause.pretty(exit.cause)}`);
  }
  return reason.error;
};

const listPath = `/v3/projects/${project}/alertPolicies`;
const itemPath = `/v3/${policyName}`;

describe("AlertPolicy log-metric visibility retry", () => {
  test("creates immediately with zero delay when the metric is already visible", async () => {
    const fake = fakeMonitoring({
      [`GET ${listPath}`]: [{ status: 200, body: { alertPolicies: [] } }],
      [`POST ${listPath}`]: [{ status: 200, body: apiAlertPolicy() }],
    });

    const { result, logs } = await runWithClock(fake, (provider) =>
      Effect.exit(provider.reconcile(reconcileInput()))
    );

    expect(Exit.isSuccess(result)).toBe(true);
    if (Exit.isSuccess(result)) {
      expect(result.value.name).toBe(policyName);
    }
    expect(fake.calls).toEqual([
      { method: "GET", pathname: listPath },
      { method: "POST", pathname: listPath },
    ]);
    expect(logs).toEqual([]);
  });

  test("retries create with capped exponential backoff until the log metric becomes visible", async () => {
    const fake = fakeMonitoring({
      [`GET ${listPath}`]: [{ status: 200, body: { alertPolicies: [] } }],
      [`POST ${listPath}`]: [
        pendingMetricNotFound(),
        pendingMetricNotFound(),
        pendingMetricNotFound(),
        pendingMetricNotFound(),
        { status: 200, body: apiAlertPolicy() },
      ],
    });
    const postCount = () =>
      fake.calls.filter((call) => call.method === "POST").length;

    const { result, logs } = await runWithClock(fake, (provider) =>
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          Effect.exit(provider.reconcile(reconcileInput()))
        );
        // Attempt 1 runs immediately; retry 1 sleeps 2s.
        yield* TestClock.adjust("1999 millis");
        expect(postCount()).toBe(1);
        yield* TestClock.adjust("1 millis");
        expect(postCount()).toBe(2);
        // Retry 2 sleeps 4s.
        yield* TestClock.adjust("3999 millis");
        expect(postCount()).toBe(2);
        yield* TestClock.adjust("1 millis");
        expect(postCount()).toBe(3);
        // Retry 3 sleeps 8s.
        yield* TestClock.adjust("7999 millis");
        expect(postCount()).toBe(3);
        yield* TestClock.adjust("1 millis");
        expect(postCount()).toBe(4);
        // Retry 4 is capped at 15s (not 16s).
        yield* TestClock.adjust("14999 millis");
        expect(postCount()).toBe(4);
        yield* TestClock.adjust("1 millis");
        expect(postCount()).toBe(5);
        return yield* Fiber.join(fiber);
      })
    );

    expect(Exit.isSuccess(result)).toBe(true);
    if (Exit.isSuccess(result)) {
      expect(result.value.name).toBe(policyName);
    }
    expect(logs).toHaveLength(4);
  });

  test("succeeds when a new log metric becomes visible just past 10 minutes", async () => {
    let attempts = 0;
    const base: ProviderService<Monitoring.AlertPolicy> = {
      list: () => Effect.succeed([]),
      delete: () => Effect.void,
      reconcile: () =>
        Effect.suspend(() => {
          attempts += 1;
          // 1st at 0s, 2nd at 2s, 3rd at 6s, 4th at 14s, then every 15s ->
          // attempt 45 lands at 629s (10m 29s), within the 12-minute bound.
          return attempts < 45
            ? Effect.fail({
                _tag: "NotFound",
                message: pendingMetricMessage(),
              })
            : Effect.succeed(existingAttributes);
        }),
    };
    const wrapped = withLogMetricVisibilityRetry(base);

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          Effect.exit(wrapped.reconcile(reconcileInput()))
        );
        yield* TestClock.adjust("10 minutes");
        expect(fiber.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("30 seconds");
        return yield* Fiber.join(fiber);
      }).pipe(
        Effect.provide(Layer.mergeAll(TestClock.layer(), Logger.layer([])))
      )
    );

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(attempts).toBe(45);
  });

  test("retries update (PATCH) when an alert policy switches to a newly created log metric", async () => {
    const fake = fakeMonitoring({
      [`GET ${itemPath}`]: [
        {
          status: 200,
          body: apiAlertPolicy({
            conditions: existingAttributes.conditions,
          }),
        },
      ],
      [`PATCH ${itemPath}`]: [
        pendingMetricNotFound(),
        pendingMetricNotFound(),
        { status: 200, body: apiAlertPolicy() },
      ],
    });

    const { result } = await runWithClock(fake, (provider) =>
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          Effect.exit(
            provider.reconcile(
              reconcileInput(existingAttributes, {
                ...alertProps,
                conditions: existingAttributes.conditions,
              })
            )
          )
        );
        yield* TestClock.adjust("6 seconds");
        return yield* Fiber.join(fiber);
      })
    );

    expect(Exit.isSuccess(result)).toBe(true);
    expect(fake.calls.filter((call) => call.method === "PATCH")).toHaveLength(
      3
    );
  });

  test("fails with AlertPolicyMetricNotVisible after the bound when a metric is never created", async () => {
    const missingMetric = "logging.googleapis.com/user/never_created_metric";
    const fake = fakeMonitoring({
      [`GET ${listPath}`]: [{ status: 200, body: { alertPolicies: [] } }],
      [`POST ${listPath}`]: [pendingMetricNotFound(missingMetric)],
    });

    const { result } = await runWithClock(fake, (provider) =>
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          Effect.exit(provider.reconcile(reconcileInput()))
        );
        yield* TestClock.adjust("11 minutes");
        expect(fiber.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 minute");
        return yield* Fiber.join(fiber);
      })
    );

    const error = failureError(result);
    expect(error).toBeInstanceOf(AlertPolicyMetricNotVisible);
    if (error instanceof AlertPolicyMetricNotVisible) {
      expect(error.id).toBe(alertLogicalId);
      expect(error.budget).toEqual(defaultLogMetricVisibilityPolicy.budget);
      expect(Duration.toMillis(error.elapsed)).toBeGreaterThan(
        Duration.toMillis(Duration.minutes(10))
      );
      expect(Duration.toMillis(error.elapsed)).toBeLessThanOrEqual(
        Duration.toMillis(defaultLogMetricVisibilityPolicy.budget)
      );
      expect(error.attempts).toBeGreaterThan(1);
      expect(error.reason).toContain(missingMetric);
      expect(error.message).toContain(alertLogicalId);
      expect(error.message).toContain(missingMetric);
    }
  });

  test("fails immediately without retrying on other NotFound and non-NotFound errors", async () => {
    const cases = [
      {
        name: "missing notification channel (404)",
        answer: {
          status: 404,
          body: {
            error: {
              code: 404,
              message:
                "Could not find notification channel projects/p/notificationChannels/missing",
              status: "NOT_FOUND",
            },
          },
        },
        expectedTag: "NotFound",
      },
      {
        name: "non-log built-in metric typo (404)",
        answer: pendingMetricNotFound("run.googleapis.com/nonexistent_metric"),
        expectedTag: "NotFound",
      },
      {
        name: "invalid filter syntax (400)",
        answer: {
          status: 400,
          body: {
            error: {
              code: 400,
              message: "Invalid filter expression",
              status: "INVALID_ARGUMENT",
            },
          },
        },
        expectedTag: "BadRequest",
      },
      {
        name: "permission denied (403)",
        answer: {
          status: 403,
          body: {
            error: {
              code: 403,
              message: "Permission monitoring.alertPolicies.create denied",
              status: "PERMISSION_DENIED",
            },
          },
        },
        expectedTag: "Forbidden",
      },
    ] as const;

    for (const testCase of cases) {
      const fake = fakeMonitoring({
        [`GET ${listPath}`]: [{ status: 200, body: { alertPolicies: [] } }],
        [`POST ${listPath}`]: [testCase.answer],
      });

      const { result, logs } = await runWithClock(fake, (provider) =>
        Effect.exit(provider.reconcile(reconcileInput()))
      );

      const error = failureError(result);
      expect(error._tag, testCase.name).toBe(testCase.expectedTag);
      expect(error, testCase.name).not.toBeInstanceOf(
        AlertPolicyMetricNotVisible
      );
      expect(
        fake.calls.filter((call) => call.method === "POST"),
        testCase.name
      ).toHaveLength(1);
      expect(logs, testCase.name).toEqual([]);
    }
  });

  test("stops retrying immediately if a later attempt fails with a different error", async () => {
    const fake = fakeMonitoring({
      [`GET ${listPath}`]: [{ status: 200, body: { alertPolicies: [] } }],
      [`POST ${listPath}`]: [
        pendingMetricNotFound(),
        {
          status: 403,
          body: {
            error: {
              code: 403,
              message: "Permission denied after token scope change",
              status: "PERMISSION_DENIED",
            },
          },
        },
      ],
    });

    const { result } = await runWithClock(fake, (provider) =>
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          Effect.exit(provider.reconcile(reconcileInput()))
        );
        yield* TestClock.adjust("2 seconds");
        return yield* Fiber.join(fiber);
      })
    );

    const error = failureError(result);
    expect(error._tag).toBe("Forbidden");
    expect(fake.calls.filter((call) => call.method === "POST")).toHaveLength(2);
  });

  test("classifies pending log-metric NotFound narrowly", () => {
    expect(
      isPendingLogMetricNotFound({
        _tag: "NotFound",
        message: pendingMetricMessage(),
      })
    ).toBe(true);
    expect(
      isPendingLogMetricNotFound({
        _tag: "NotFound",
        message: pendingMetricMessage("run.googleapis.com/request_count"),
      })
    ).toBe(false);
    expect(
      isPendingLogMetricNotFound({
        _tag: "NotFound",
        message: "No alert policy found",
      })
    ).toBe(false);
    expect(
      isPendingLogMetricNotFound({
        _tag: "BadRequest",
        message: pendingMetricMessage(),
      })
    ).toBe(false);
  });

  test("delegates read and delete to the underlying AlertPolicy provider", async () => {
    const fake = fakeMonitoring({
      [`GET ${itemPath}`]: [{ status: 200, body: apiAlertPolicy() }],
      [`DELETE ${itemPath}`]: [{ status: 200, body: {} }],
    });

    const { result } = await runWithClock(fake, (provider) =>
      Effect.gen(function* () {
        const read = provider.read
          ? yield* provider.read({
              id: alertLogicalId,
              fqn: alertLogicalId,
              instanceId: "inst-1",
              olds: alertProps,
              output: existingAttributes,
            })
          : undefined;
        yield* provider.delete({
          id: alertLogicalId,
          fqn: alertLogicalId,
          instanceId: "inst-1",
          olds: alertProps,
          output: existingAttributes,
          session,
          bindings: [],
        });
        return read;
      })
    );

    expect(result?.name).toBe(policyName);
    expect(fake.calls).toEqual([
      { method: "GET", pathname: itemPath },
      { method: "DELETE", pathname: itemPath },
    ]);
  });
});

describe("AlertPolicy provider registration", () => {
  test("overrides GCP.Monitoring.AlertPolicy directly on the workspace stack", async () => {
    const platform = Layer.mergeAll(
      PlatformServices,
      FetchHttpClient.layer,
      layerNonInteractive(),
      Layer.provide(AlchemyContextLive, PlatformServices),
      Layer.provide(AuthProvidersLive, PlatformServices),
      Layer.provide(ProfileStoreLive, PlatformServices),
      Layer.provide(CredentialsStoreLive, PlatformServices)
    );
    const registration = await Effect.runPromise(
      Effect.gen(function* () {
        const context = yield* Effect.context<never>();
        const direct = context.mapUnsafe.get(Monitoring.AlertPolicy.Type);
        const resolved = yield* tryFindProviderByType<Monitoring.AlertPolicy>(
          Monitoring.AlertPolicy.Type
        );
        return {
          hasDirectOverride: direct !== undefined,
          matchesResolved: Option.isSome(resolved) && direct === resolved.value,
        };
      }).pipe(
        Effect.provide(workspaceStack.providers.pipe(Layer.provide(platform))),
        provideFreshArtifactStore,
        Effect.provide(platform),
        Effect.provideService(Stage, "sandbox"),
        Effect.provideService(Stack.Stack, testStack),
        Effect.scoped
      )
    );

    expect(registration).toEqual({
      hasDirectOverride: true,
      matchesResolved: true,
    });
  });
});
