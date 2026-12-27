import { describe, expect, test } from "bun:test";
import { Credentials, GcpEnvironment } from "@alchemy.run/gcp";
import * as Run from "@alchemy.run/gcp/Run";
import {
  previewAccountLogicalIds,
  previewEnvironmentState,
  previewServiceAccounts,
  previewServiceLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as GcpRetry from "@distilled.cloud/gcp/Retry";
import * as Alchemy from "alchemy";
import { Unowned } from "alchemy/AdoptPolicy";
import { tryFindProviderByType } from "alchemy/Provider";
import * as Stack from "alchemy/Stack";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import { evaluate } from "../stack-evaluation.test-utils";
import { scope } from "./preview-environment.test-utils";
import { previewEnvironmentServiceProps } from "./preview-environment-service-props";
import { declarePreviewEnvironmentServices } from "./preview-environment-services";
import {
  type PreviewServiceBindings,
  previewEnvironmentTarget,
} from "./preview-environment-target";
import { externalImagesOnly } from "./preview-image-runtime";
import {
  cloudRunOrigin,
  type PreviewInitialService,
  previewInitialServices,
} from "./preview-initial-services";
import {
  initialServiceBindings,
  initialServicesFor,
  syntheticDoneOperation,
  syntheticReadyService,
  syntheticRunningOperation,
  syntheticServiceUid,
} from "./preview-initial-services.test-utils";

const prNumber = 1878;
const token = "synthetic-access-token";
const project = "deskohub-workspace-sandbox";
const region = "europe-west1";
const env = scope(prNumber);
const services = await initialServicesFor(prNumber);

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

interface Sent {
  readonly method: string;
  readonly url: string;
  readonly body: string | undefined;
}

const notFound = {
  status: 404,
  body: {
    error: {
      code: 404,
      message: "Resource not found.",
      status: "NOT_FOUND",
    },
  },
};

/** Synthetic Google: answers each `METHOD url` in turn, the last repeating. */
const fakeGoogle = (
  script: Readonly<Record<string, ReadonlyArray<Answer>>>
) => {
  const log: Sent[] = [];
  const queued = new Map(
    Object.entries(script).map(([key, answers]) => [key, [...answers]])
  );
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    const body =
      init?.body === undefined || init.body === null
        ? undefined
        : new TextDecoder().decode(
            init.body instanceof Uint8Array
              ? init.body
              : new TextEncoder().encode(String(init.body))
          );
    log.push({ method, url, body });
    const answers = queued.get(`${method} ${url}`) ?? [];
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    if (answer === undefined) throw new Error(`unscripted ${method} ${url}`);
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { "content-type": "application/json" },
    });
  };
  return {
    log,
    fetch: Object.assign(fetch, { preconnect: () => undefined }),
  };
};

const environment = Layer.succeed(
  GcpEnvironment,
  Effect.succeed({ accessToken: Redacted.make(token), project, region })
);
const credentials = Layer.succeed(
  Credentials,
  Effect.succeed({ accessToken: Redacted.make(token), projectId: project })
);

/** The runtime account as IAM answers for it. */
const runtimeAccount = (service: PreviewInitialService) => {
  const email = service.runtimeAccount.readUrl.split("/").at(-1) ?? "";
  return {
    name: `projects/${project}/serviceAccounts/${email}`,
    projectId: project,
    uniqueId: "104729384756102938475",
    email,
    etag: "MDEwMjE5MjA=",
    oauth2ClientId: "104729384756102938475",
  };
};

/** The resolved props the declaration gives a service on deploy. */
const deployedProps = async (service: PreviewInitialService) => {
  const target = await Effect.runPromise(
    previewEnvironmentTarget(initialServiceBindings(prNumber))
  );
  return {
    ...previewEnvironmentServiceProps(service.role, target),
    isExternal: true,
  };
};

/** Plans a read and applies a create of one service, as a first deploy does. */
const reconcileService = (
  logicalId: string,
  props: Run.ServiceProps,
  fetch: typeof globalThis.fetch,
  { planOnly = false } = {}
) =>
  Effect.gen(function* () {
    const found = yield* tryFindProviderByType<Run.Service>(Run.Service.Type);
    if (Option.isNone(found)) throw new Error("expected the provider");
    const provider = found.value;
    if (provider.read === undefined) throw new Error("expected a read");
    const read = yield* provider.read({
      id: logicalId,
      fqn: logicalId,
      instanceId: "inst-1",
      olds: props,
      output: undefined,
    });
    if (planOnly) return { read, output: undefined };
    const output = yield* provider.reconcile({
      id: logicalId,
      fqn: logicalId,
      instanceId: "inst-1",
      news: props,
      olds: undefined,
      output: undefined,
      session: { note: () => Effect.void },
      bindings: [],
    });
    return { read, output };
  }).pipe(
    Effect.provide(
      Run.ServiceProvider().pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            environment,
            credentials,
            externalImagesOnly,
            FetchHttpClient.layer
          )
        )
      )
    ),
    GcpRetry.none,
    Effect.provideService(FetchHttpClient.Fetch, fetch),
    Effect.provideService(Alchemy.Stage, env.environment_id),
    Effect.provideService(Stack.Stack, {
      name: previewEnvironmentState.stack,
      stage: env.environment_id,
      resources: {},
      bindings: {},
      actions: {},
    })
  );

const deploy = (...args: Parameters<typeof reconcileService>) =>
  Effect.runPromiseExit(reconcileService(...args));

/** The exchange of a first create that succeeds on its first poll. */
const firstCreate = (
  service: PreviewInitialService,
  readback: ReadyService = syntheticReadyService(service)
) => {
  const operation = syntheticRunningOperation(service);
  return {
    [`GET ${service.readUrl}`]: [
      notFound,
      notFound,
      { status: 200, body: readback },
    ],
    [`GET ${service.runtimeAccount.readUrl}`]: [
      { status: 200, body: runtimeAccount(service) },
    ],
    [`POST ${service.createUrl}`]: [{ status: 200, body: operation }],
    [`GET ${cloudRunOrigin}/v2/${operation.name}`]: [
      { status: 200, body: syntheticDoneOperation(service) },
    ],
  };
};

const exchanged = (log: ReadonlyArray<Sent>) =>
  log.map(({ method, url }) => `${method} ${url}`);

const only = (index: number) => {
  const service = services[index];
  if (service === undefined) throw new Error("expected a service");
  return service;
};

type ReadyService = ReturnType<typeof syntheticReadyService>;
type ReadyContainer = ReadyService["template"]["containers"][number];
type ReadyEnv = ReadyContainer["env"][number];

/** A ready readback with its first container changed. */
const withContainer = (
  service: PreviewInitialService,
  change: (container: ReadyContainer) => object
) => {
  const ready = syntheticReadyService(service);
  const [container] = ready.template.containers;
  if (container === undefined) throw new Error("expected a container");
  return {
    ...ready,
    template: { ...ready.template, containers: [change(container)] },
  };
};

/** A ready readback whose database URL is bound differently. */
type DatabaseBinding =
  | { readonly value: string }
  | {
      readonly valueSource: {
        readonly secretKeyRef: {
          readonly secret: string;
          readonly version: string;
        };
      };
    };

/** Fields a Cloud Run template answer may differ in. */
interface TemplateDrift {
  readonly serviceAccount?: string;
  readonly revision?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly vpcAccess?: { readonly egress: string };
  readonly volumes?: ReadonlyArray<{ readonly name: string }>;
  readonly timeout?: string;
  readonly executionEnvironment?: string;
  readonly scaling?: {
    readonly minInstanceCount?: number;
    readonly maxInstanceCount: number;
  };
  readonly containers?: ReadonlyArray<
    ReadyContainer | { readonly image: string }
  >;
}

const withDatabaseUrl = (
  service: PreviewInitialService,
  binding: DatabaseBinding
) =>
  withContainer(service, (container) => ({
    ...container,
    env: container.env.map((variable: ReadyEnv) =>
      variable.name === "DATABASE_URL"
        ? { name: "DATABASE_URL", ...binding }
        : variable
    ),
  }));

const withTemplate = (
  service: PreviewInitialService,
  change: TemplateDrift
) => {
  const ready = syntheticReadyService(service);
  return { ...ready, template: { ...ready.template, ...change } };
};

describe("previewInitialServices", () => {
  test("describes every service of the draining declaration, in role order", async () => {
    const bindings = initialServiceBindings(prNumber);
    const target = await Effect.runPromise(previewEnvironmentTarget(bindings));
    const { exit, resources } = await evaluate(
      declarePreviewEnvironmentServices(bindings, "draining").pipe(
        Effect.provideService(Alchemy.Stage, env.environment_id)
      ),
      { name: previewEnvironmentState.stack, stage: env.environment_id }
    );
    expect(exit._tag).toBe("Success");
    const declared = Object.entries(resources)
      .filter(([, resource]) => resource.Type === Run.Service.Type)
      .map(([id]) => id);
    expect(services.map((service) => service.logicalId)).toEqual(
      Object.values(previewServiceLogicalIds)
    );
    expect([...declared].sort()).toEqual(
      services.map((service) => service.logicalId).sort()
    );
    const parent = `projects/${project}/locations/${region}`;
    for (const service of services) {
      const { role } = service;
      const props = previewEnvironmentServiceProps(role, target);
      const name = `${parent}/services/${env.services[role]}`;
      const runtime = previewServiceAccounts[role].runtime;
      expect(service).toEqual({
        logicalId: previewServiceLogicalIds[role],
        role,
        readUrl: `https://run.googleapis.com/v2/${name}`,
        createUrl: `https://run.googleapis.com/v2/${parent}/services?serviceId=${env.services[role]}`,
        body: {
          labels: {
            ...props.labels,
            "alchemy-stack": previewEnvironmentState.stack.toLowerCase(),
            "alchemy-stage": env.environment_id,
            "alchemy-id": previewServiceLogicalIds[role].toLowerCase(),
          },
          invokerIamDisabled: false,
          scaling: props.scaling,
          traffic: props.traffic,
          template: props.template,
        },
        readAfterCreate: true,
        runtimeAccount: {
          logicalId: previewAccountLogicalIds[runtime],
          readUrl: `https://iam.googleapis.com/v1/projects/-/serviceAccounts/${env.service_accounts[runtime]}`,
        },
        operation: expect.any(Function),
        identity: expect.any(Function),
      });
      const [container] = props.template.containers;
      expect(container?.image).toBe(bindings.rollout.image);
      expect(container?.image).toMatch(/@sha256:[0-9a-f]{64}$/);
      expect(
        container?.env.filter(({ name }) => name === "DATABASE_URL")
      ).toEqual([
        {
          name: "DATABASE_URL",
          valueSource: {
            secretKeyRef: { secret: bindings.database.secretId, version: "1" },
          },
        },
      ]);
    }
  });

  test("matches the exact requests the installed provider sends for a first create", async () => {
    for (const service of services) {
      const props = await deployedProps(service);
      const ready = syntheticReadyService(service);
      const fake = fakeGoogle(firstCreate(service, ready));

      const exit = await deploy(service.logicalId, props, fake.fetch);

      if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause));
      expect(exit.value.read).toBeUndefined();
      expect(exit.value.output?.uid).toBe(syntheticServiceUid(service));
      const operation = syntheticRunningOperation(service);
      const operationUrl = `${cloudRunOrigin}/v2/${operation.name}`;
      // Plan read, runtime account, reconcile read, create, one poll and
      // the readback. No PATCH, IAM policy change or retry.
      expect(exchanged(fake.log)).toEqual([
        `GET ${service.readUrl}`,
        `GET ${service.runtimeAccount.readUrl}`,
        `GET ${service.readUrl}`,
        `POST ${service.createUrl}`,
        `GET ${operationUrl}`,
        `GET ${service.readUrl}`,
      ]);
      const posted = fake.log[3]?.body ?? "";
      expect(posted).toBe(JSON.stringify(service.body));
      for (const [index, sent] of fake.log.entries()) {
        if (index !== 3) expect(sent.body).toBeUndefined();
      }
      expect(service.operation(JSON.stringify(operation))).toEqual({
        name: operation.name,
        url: operationUrl,
        done: false,
      });
      expect(
        service.operation(JSON.stringify(syntheticDoneOperation(service)))
      ).toEqual({ name: operation.name, url: operationUrl, done: true });
      expect(service.identity(JSON.stringify(ready))).toBe(
        syntheticServiceUid(service)
      );
    }
  });

  test("polls a running operation and a reconciling service until ready", async () => {
    const service = only(0);
    const props = await deployedProps(service);
    const running = syntheticRunningOperation(service);
    const pending = {
      ...syntheticReadyService(service),
      reconciling: true,
      terminalCondition: { type: "Ready", state: "CONDITION_RECONCILING" },
    };
    const ready = syntheticReadyService(service);
    const fake = fakeGoogle({
      ...firstCreate(service),
      [`GET ${service.readUrl}`]: [
        notFound,
        notFound,
        { status: 200, body: pending },
        { status: 200, body: ready },
      ],
      [`GET ${cloudRunOrigin}/v2/${running.name}`]: [
        { status: 200, body: running },
        { status: 200, body: syntheticDoneOperation(service) },
      ],
    });

    const { output } = await Effect.runPromise(
      Effect.gen(function* () {
        const deployment = yield* Effect.forkChild(
          reconcileService(service.logicalId, props, fake.fetch)
        );
        // The provider waits five seconds between operation polls, then
        // four more before retrying a service that is still reconciling.
        yield* TestClock.adjust("4 seconds");
        expect(fake.log).toHaveLength(5);
        yield* TestClock.adjust("4 seconds");
        expect(fake.log).toHaveLength(7);
        yield* TestClock.adjust("1 second");
        return yield* Fiber.join(deployment);
      }).pipe(Effect.provide(TestClock.layer()))
    );
    expect(output?.uid).toBe(syntheticServiceUid(service));
    expect(exchanged(fake.log)).toEqual([
      `GET ${service.readUrl}`,
      `GET ${service.runtimeAccount.readUrl}`,
      `GET ${service.readUrl}`,
      `POST ${service.createUrl}`,
      `GET ${cloudRunOrigin}/v2/${running.name}`,
      `GET ${cloudRunOrigin}/v2/${running.name}`,
      `GET ${service.readUrl}`,
      `GET ${service.readUrl}`,
    ]);
    expect(service.operation(JSON.stringify(running))?.done).toBe(false);
    expect(service.identity(JSON.stringify(pending))).toBeUndefined();
    expect(service.identity(JSON.stringify(ready))).toBe(
      syntheticServiceUid(service)
    );
  });

  test("refuses a readback the provider would patch", async () => {
    const service = only(1);
    const props = await deployedProps(service);
    // Cloud Run omits the default zero minimum. The provider would
    // rewrite either scaling block if that field appeared on readback.
    const extra = { minInstanceCount: 0, maxInstanceCount: 1 };
    const ready = syntheticReadyService(service);
    const cases = [
      { drifted: withTemplate(service, { scaling: extra }), mask: "template" },
      { drifted: { ...ready, scaling: extra }, mask: "scaling" },
    ];
    for (const { drifted, mask } of cases) {
      const operation = syntheticRunningOperation(service);
      const operationUrl = `${cloudRunOrigin}/v2/${operation.name}`;
      const patch = `PATCH ${service.readUrl}?updateMask=${mask}`;
      const patched = fakeGoogle({
        ...firstCreate(service),
        [`GET ${service.readUrl}`]: [
          notFound,
          notFound,
          { status: 200, body: drifted },
          { status: 200, body: ready },
        ],
        [patch]: [{ status: 200, body: operation }],
      });

      const exit = await deploy(service.logicalId, props, patched.fetch);

      if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause));
      expect(exchanged(patched.log)).toEqual([
        `GET ${service.readUrl}`,
        `GET ${service.runtimeAccount.readUrl}`,
        `GET ${service.readUrl}`,
        `POST ${service.createUrl}`,
        `GET ${operationUrl}`,
        `GET ${service.readUrl}`,
        patch,
        `GET ${operationUrl}`,
        `GET ${service.readUrl}`,
      ]);
      expect(service.identity(JSON.stringify(drifted))).toBeUndefined();
    }
  });

  test("never adopts a service another stack or PR answers with", async () => {
    const service = only(0);
    const props = await deployedProps(service);
    const ready = syntheticReadyService(service);
    const foreign = {
      ...ready,
      labels: { ...ready.labels, "alchemy-stage": "wp-other-1878" },
    };
    // The plan read reports a foreign service as unowned, not as absent.
    const plan = fakeGoogle({
      [`GET ${service.readUrl}`]: [{ status: 200, body: foreign }],
    });
    const read = await deploy(service.logicalId, props, plan.fetch, {
      planOnly: true,
    });
    if (Exit.isFailure(read)) throw new Error(Cause.pretty(read.cause));
    expect(Unowned.is(read.value.read)).toBe(true);
    expect(exchanged(plan.log)).toEqual([`GET ${service.readUrl}`]);
    expect(service.identity(JSON.stringify(foreign))).toBeUndefined();

    // A 409 on the create is swallowed, and the provider patches whatever
    // the name holds into its own labels.
    const conflict = fakeGoogle({
      ...firstCreate(service),
      [`GET ${service.readUrl}`]: [
        notFound,
        notFound,
        { status: 200, body: foreign },
        { status: 200, body: ready },
      ],
      [`POST ${service.createUrl}`]: [
        {
          status: 409,
          body: {
            error: {
              code: 409,
              message: "Resource already exists.",
              status: "ALREADY_EXISTS",
            },
          },
        },
      ],
      [`PATCH ${service.readUrl}?updateMask=labels`]: [
        { status: 200, body: syntheticDoneOperation(service) },
      ],
    });
    const adopted = await deploy(service.logicalId, props, conflict.fetch);
    if (Exit.isFailure(adopted)) throw new Error(Cause.pretty(adopted.cause));
    expect(exchanged(conflict.log)).toEqual([
      `GET ${service.readUrl}`,
      `GET ${service.runtimeAccount.readUrl}`,
      `GET ${service.readUrl}`,
      `POST ${service.createUrl}`,
      `GET ${service.readUrl}`,
      `PATCH ${service.readUrl}?updateMask=labels`,
      `GET ${service.readUrl}`,
    ]);
  });

  test("gives a sibling PR distinct requests and refuses its answers", async () => {
    const sibling = await initialServicesFor(prNumber + 1);
    const ours = new Set(
      services.flatMap((service) => [service.readUrl, service.createUrl])
    );
    for (const [index, other] of sibling.entries()) {
      const own = only(index);
      expect(other.logicalId).toBe(own.logicalId);
      expect(ours.has(other.readUrl)).toBe(false);
      expect(ours.has(other.createUrl)).toBe(false);
      expect(
        own.identity(JSON.stringify(syntheticReadyService(other)))
      ).toBeUndefined();
      expect(
        own.operation(JSON.stringify(syntheticRunningOperation(other)))
      ).toBeUndefined();
      expect(
        own.operation(JSON.stringify(syntheticDoneOperation(other)))
      ).toBeUndefined();
    }
  });

  test("refuses unsafe, drifted or unrecognized service answers", () => {
    const service = only(0);
    const ready = syntheticReadyService(service);
    const name = ready.name;
    const [route] = ready.traffic;
    const refused: ReadonlyArray<unknown> = [
      { ...ready, invokerIamDisabled: true },
      { ...ready, ingress: "INGRESS_TRAFFIC_INTERNAL_ONLY" },
      { ...ready, iapEnabled: true },
      { ...ready, defaultUriDisabled: true },
      { ...ready, description: "someone else's" },
      { ...ready, annotations: { owner: "someone" } },
      { ...ready, customAudiences: ["https://example.invalid"] },
      { ...ready, labels: { ...ready.labels, extra: "label" } },
      { ...ready, labels: { ...ready.labels, "alchemy-id": "Other" } },
      { ...ready, name: `${name}-other` },
      { ...ready, uid: "not-a-uid" },
      { ...ready, generation: "2", observedGeneration: "2" },
      { ...ready, observedGeneration: undefined },
      { ...ready, reconciling: true },
      { ...ready, deleteTime: "2026-12-16T10:00:00Z" },
      { ...ready, expireTime: "2026-12-17T10:00:00Z" },
      {
        ...ready,
        terminalCondition: { type: "Ready", state: "CONDITION_FAILED" },
      },
      {
        ...ready,
        conditions: [{ type: "RoutesReady", state: "CONDITION_FAILED" }],
      },
      { ...ready, latestReadyRevision: `${name}/revisions/other` },
      { ...ready, latestCreatedRevision: `${name}/revisions/other` },
      {
        ...ready,
        traffic: [
          { type: "TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST", percent: 100 },
        ],
      },
      {
        ...ready,
        traffic: [
          { ...route, percent: 50 },
          { ...route, tag: "other", percent: 50 },
        ],
      },
      { ...ready, traffic: [{ ...route, tag: "other" }] },
      { ...ready, trafficStatuses: [] },
      { ...ready, uri: "https://example.invalid" },
      { ...ready, urls: ["https://example.invalid"] },
      { ...ready, scaling: { minInstanceCount: 1, maxInstanceCount: 3 } },
      { ...ready, binaryAuthorization: { useDefault: true } },
      { ...ready, unknown: true },
      withTemplate(service, { serviceAccount: env.service_accounts.worker }),
      withTemplate(service, { revision: "other" }),
      withTemplate(service, { labels: {} }),
      withTemplate(service, { vpcAccess: { egress: "ALL_TRAFFIC" } }),
      withTemplate(service, { volumes: [{ name: "data" }] }),
      withTemplate(service, { timeout: "3600s" }),
      withTemplate(service, {
        executionEnvironment: "EXECUTION_ENVIRONMENT_GEN1",
      }),
      withTemplate(service, {
        scaling: { minInstanceCount: 1, maxInstanceCount: 3 },
      }),
      withTemplate(service, {
        containers: [
          ...ready.template.containers,
          { image: "us-docker.pkg.dev/cloudrun/container/hello" },
        ],
      }),
      withContainer(service, (container) => ({
        ...container,
        image: "us-docker.pkg.dev/cloudrun/container/hello",
      })),
      withContainer(service, (container) => ({
        ...container,
        image: String(container.image).replace(/@sha256:.*/, ":latest"),
      })),
      withContainer(service, (container) => ({
        ...container,
        command: ["sh"],
      })),
      withContainer(service, (container) => ({
        ...container,
        env: [...container.env, { name: "EXTRA", value: "1" }],
      })),
      withDatabaseUrl(service, {
        valueSource: {
          secretKeyRef: {
            secret: initialServiceBindings(prNumber).database.secretId,
            version: "latest",
          },
        },
      }),
      withDatabaseUrl(service, {
        valueSource: {
          secretKeyRef: {
            secret: `projects/${project}/secrets/other-database`,
            version: "1",
          },
        },
      }),
      withDatabaseUrl(service, { value: "postgresql://leak" }),
      withContainer(service, (container) => ({
        ...container,
        resources: { limits: { memory: "1Gi" }, cpuIdle: true },
      })),
      withContainer(service, (container) => ({
        ...container,
        ports: [{ name: "h2c", containerPort: 8080 }],
      })),
      withContainer(service, (container) => ({
        ...container,
        startupProbe: { tcpSocket: { port: 8080 } },
      })),
      withContainer(service, (container) => ({
        ...container,
        livenessProbe: { httpGet: { path: "/healthz", port: 8080 } },
      })),
      withContainer(service, (container) => ({
        ...container,
        volumeMounts: [{ name: "data", mountPath: "/data" }],
      })),
      { error: { code: 404, status: "NOT_FOUND" } },
      syntheticDoneOperation(service),
      [],
      null,
    ];
    for (const [index, answer] of refused.entries()) {
      if (service.identity(JSON.stringify(answer)) !== undefined) {
        throw new Error(`accepted refused answer ${index}`);
      }
    }
    for (const text of ["", "{", "not json"]) {
      expect(service.identity(text)).toBeUndefined();
    }
  });

  test("tolerates Google's omitted defaults and output-only metadata", () => {
    for (const service of services) {
      const ready = syntheticReadyService(service);
      const minimal = withContainer(service, (container) => ({
        image: container.image,
        env: container.env,
        resources: {
          limits: { memory: "1Gi" },
          cpuIdle: true,
          startupCpuBoost: true,
        },
        ports: [{ containerPort: 8080 }],
        startupProbe: { httpGet: { path: "/healthz", port: 8080 } },
      }));
      const {
        updateTime: _updateTime,
        creator: _creator,
        lastModifier: _lastModifier,
        ingress: _ingress,
        launchStage: _launchStage,
        conditions: _conditions,
        urls: _urls,
        etag: _etag,
        ...bare
      } = { ...minimal, template: { ...minimal.template } };
      const {
        timeout: _timeout,
        maxInstanceRequestConcurrency: _max,
        ...template
      } = bare.template;
      const uid = syntheticServiceUid(service);
      expect(service.identity(JSON.stringify(ready))).toBe(uid);
      expect(service.identity(JSON.stringify({ ...bare, template }))).toBe(uid);
      expect(
        service.identity(
          JSON.stringify({
            ...ready,
            invokerIamDisabled: false,
            reconciling: false,
            annotations: {},
          })
        )
      ).toBe(uid);
    }
  });

  test("checks only this service's create operation", () => {
    const service = only(2);
    const running = syntheticRunningOperation(service);
    const done = syntheticDoneOperation(service);
    const other = only(1);
    const refused: ReadonlyArray<unknown> = [
      { ...done, error: { code: 9, message: "failed" } },
      { ...running, error: { code: 9, message: "failed" } },
      { ...running, response: done.response },
      { ...running, name: running.name.replace("europe-west1", "us-central1") },
      {
        ...running,
        name: running.name.replace(
          "deskohub-workspace-sandbox",
          "other-project"
        ),
      },
      { ...running, name: `${running.name}/extra` },
      { ...running, metadata: { ...running.metadata, name: other.readUrl } },
      {
        ...running,
        metadata: {
          ...running.metadata,
          "@type": "type.googleapis.com/google.cloud.run.v2.Job",
        },
      },
      { ...running, metadata: undefined },
      { ...running, done: "yes" },
      { ...running, unknown: true },
      syntheticReadyService(service),
      [],
      null,
    ];
    for (const [index, answer] of refused.entries()) {
      if (service.operation(JSON.stringify(answer)) !== undefined) {
        throw new Error(`accepted refused operation ${index}`);
      }
    }
    for (const text of ["", "{", "not json"]) {
      expect(service.operation(text)).toBeUndefined();
    }
  });

  test("refuses invalid bindings and any database version except 1", async () => {
    const valid = initialServiceBindings(prNumber);
    const invalid: ReadonlyArray<object | undefined> = [
      initialServiceBindings(prNumber, "2"),
      initialServiceBindings(prNumber, "4"),
      initialServiceBindings(prNumber, "latest"),
      initialServiceBindings(prNumber, "01"),
      { ...valid, database: { ...valid.database, secretId: "other-database" } },
      { ...valid, database: { ...valid.database, neonBranchId: "br-other" } },
      {
        ...valid,
        rollout: { ...valid.rollout, image: `${valid.rollout.image}0` },
      },
      {
        ...valid,
        rollout: {
          ...valid.rollout,
          image_digest: `sha256:${"e".repeat(64)}`,
        },
      },
      { ...valid, rollout: { ...valid.rollout, action: "reuse" } },
      { ...valid, approval: { ...valid.approval, pr_number: "0" } },
      { ...valid, approval: { ...valid.approval, repository_id: "1" } },
      { ...valid, approval: undefined },
      {},
      undefined,
    ];
    for (const [index, bindings] of invalid.entries()) {
      // Bindings cross the controller boundary as JSON.
      const decoded: PreviewServiceBindings = JSON.parse(
        JSON.stringify(bindings) ?? "null"
      );
      const exit = await Effect.runPromiseExit(previewInitialServices(decoded));
      if (Exit.isSuccess(exit)) throw new Error(`accepted bindings ${index}`);
    }
  });

  test("calls only Cloud Run and IAM", () => {
    for (const service of services) {
      expect(service.readUrl.startsWith(`${cloudRunOrigin}/v2/`)).toBe(true);
      expect(service.createUrl.startsWith(`${cloudRunOrigin}/v2/`)).toBe(true);
      expect(
        service.runtimeAccount.readUrl.startsWith(
          "https://iam.googleapis.com/v1/projects/-/serviceAccounts/"
        )
      ).toBe(true);
    }
  });
});
