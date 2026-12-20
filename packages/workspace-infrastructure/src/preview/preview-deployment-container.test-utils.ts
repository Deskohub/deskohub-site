// Synthetic Secret Manager and the installed Alchemy Secret provider, as
// one deployment container apply drives them through the adapter's fetch.
import { Credentials, GcpEnvironment } from "@alchemy.run/gcp";
import * as SecretManager from "@alchemy.run/gcp/SecretManager";
import {
  previewDeploymentSecret,
  previewEnvironmentResources,
  previewRecordStack,
  previewSandboxProject,
  previewSandboxProjectNumber,
  previewSandboxRegion,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { tryFindProviderByType } from "alchemy/Provider";
import * as Stack from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

export const prNumber = 1878;
export const deploymentId = "dpl_Synthetic1878";
// The token the installed provider's test environment sends.
export const token = "synthetic-access-token";
export const createTime = "2026-12-17T09:00:00.123456Z";

const secretHost = "https://secretmanager.googleapis.com/v1";

/** One deployment's secret container and the URLs the provider sends. */
export const containerOf = (pr = prNumber, deployment = deploymentId) => {
  const { environment_id: stage } = previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber: pr,
  });
  const identity = previewDeploymentSecret(stage, deployment);
  const logicalId = identity.logicalIds.secret;
  return {
    stage,
    logicalId,
    secretId: identity.secretId,
    readUrl: `${secretHost}/projects/${previewSandboxProject}/secrets/${identity.secretId}`,
    createUrl: `${secretHost}/projects/${previewSandboxProject}/secrets?secretId=${identity.secretId}`,
    labels: {
      "alchemy-stack": previewRecordStack.toLowerCase(),
      "alchemy-stage": stage,
      "alchemy-id": logicalId.toLowerCase(),
    },
    /** The secret's declared props, as `declarePreviewDeploymentSecret` gives them. */
    props: {
      secretId: identity.secretId,
      replication: {
        userManaged: { replicas: [{ location: previewSandboxRegion }] },
      },
    } satisfies SecretManager.SecretProps,
  };
};

export const container = containerOf();

/** Fields a created container's metadata may differ in. */
export interface SecretAnswer {
  readonly name?: string;
  readonly replication?: {
    readonly automatic?: Readonly<Record<string, string>>;
    readonly userManaged?: {
      readonly replicas: ReadonlyArray<{ readonly location: string }>;
    };
  };
  readonly createTime?: string | undefined;
  readonly labels?: Readonly<Record<string, string>>;
  readonly versionAliases?: Readonly<Record<string, string>>;
  readonly expireTime?: string;
  readonly rotation?: { readonly rotationPeriod: string };
}

/** Google's metadata of a created container, with `overrides`. */
export const liveSecret = (overrides: SecretAnswer = {}, of = container) => ({
  name: `projects/${previewSandboxProjectNumber}/secrets/${of.secretId}`,
  replication: {
    userManaged: { replicas: [{ location: previewSandboxRegion }] },
  },
  createTime,
  labels: of.labels,
  etag: '"16455b7c5d1a8f"',
  ...overrides,
});

export const notFoundText = JSON.stringify({
  error: { code: 404, message: "absent", status: "NOT_FOUND" },
});

export interface Sent {
  readonly method: string;
  readonly url: string;
  readonly body: string;
}

export interface Answer {
  readonly status: number;
  readonly text: string;
}

/**
 * Synthetic Secret Manager: a create stores the posted container, a read
 * returns it or NOT_FOUND, and `answer` may replace any response by its
 * position in the log. Everything else is a 400.
 */
export const syntheticGoogle = (
  options: {
    readonly existing?: boolean;
    readonly answer?: (sent: Sent, index: number) => Answer | undefined;
    readonly fail?: (sent: Sent, index: number) => boolean;
  } = {}
) => {
  const log: Sent[] = [];
  let stored: object | undefined = options.existing ? liveSecret() : undefined;
  const request = async (url: string, init: RequestInit) => {
    const body = await new Request(url, init).text();
    const sent = { method: String(init.method), url, body };
    const index = log.push(sent) - 1;
    if (options.fail?.(sent, index)) throw new TypeError("connection reset");
    const override = options.answer?.(sent, index);
    if (override)
      return new Response(override.text, {
        status: override.status,
        headers: { "content-type": "application/json" },
      });
    if (sent.method === "GET" && url === container.readUrl)
      return stored
        ? Response.json(stored)
        : new Response(notFoundText, { status: 404 });
    if (sent.method === "POST" && url === container.createUrl) {
      if (stored)
        return Response.json(
          { error: { code: 409, status: "ALREADY_EXISTS" } },
          { status: 409 }
        );
      stored = liveSecret();
      return Response.json(stored);
    }
    return Response.json(
      { error: { code: 400, status: "INVALID_ARGUMENT" } },
      { status: 400 }
    );
  };
  return { request, log, stored: () => stored };
};

const ambient = Layer.mergeAll(
  Layer.succeed(
    GcpEnvironment,
    Effect.succeed({
      accessToken: Redacted.make(token),
      project: previewSandboxProject,
      region: previewSandboxRegion,
    })
  ),
  Layer.succeed(
    Credentials,
    Effect.succeed({
      accessToken: Redacted.make(token),
      projectId: previewSandboxProject,
    })
  ),
  FetchHttpClient.layer
);

/**
 * Runs `use` with the installed Secret provider over `fetch`, moving the
 * provider's and client's retry clock forward.
 */
const withSecretProvider = <A>(
  fetch: typeof globalThis.fetch,
  use: (
    provider: Provider,
    base: { id: string; fqn: string; instanceId: string }
  ) => Effect.Effect<A, unknown>,
  of = container
) => {
  const run = Effect.gen(function* () {
    const found = yield* tryFindProviderByType<SecretManager.Secret>(
      SecretManager.Secret.Type
    );
    if (Option.isNone(found)) return yield* Effect.die("no provider");
    return yield* use(found.value, {
      id: of.logicalId,
      fqn: of.logicalId,
      instanceId: "instance",
    });
  });
  const program = Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.exit(run));
    for (let step = 0; step < 400; step++) {
      if (fiber.pollUnsafe() !== undefined) break;
      yield* TestClock.adjust("10 seconds");
      yield* Effect.promise(
        () => new Promise((resolve) => setTimeout(resolve, 1))
      );
    }
    return yield* Fiber.join(fiber);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(SecretManager.SecretProvider(), TestClock.layer()).pipe(
        Layer.provideMerge(ambient)
      )
    ),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
    Effect.provideService(Stage, of.stage),
    Effect.provideService(Stack.Stack, {
      name: previewRecordStack,
      stage: of.stage,
      resources: {},
      bindings: {},
      actions: {},
    })
  );
  return Effect.runPromise(program);
};

type Provider =
  Effect.Success<
    ReturnType<typeof tryFindProviderByType<SecretManager.Secret>>
  > extends Option.Option<infer P>
    ? P
    : never;

/** The provider's plan read; the read output, or undefined when it fails. */
export const planRead = (fetch: typeof globalThis.fetch, of = container) =>
  withSecretProvider(
    fetch,
    (provider, base) =>
      provider.read
        ? provider.read({ ...base, olds: of.props, output: undefined })
        : Effect.die("The installed provider reads"),
    of
  ).then((exit) => ({ ok: Exit.isSuccess(exit), exit }));

/** The provider's apply of the declared container. */
export const reconcile = (fetch: typeof globalThis.fetch, of = container) =>
  withSecretProvider(
    fetch,
    (provider, base) =>
      provider.reconcile({
        ...base,
        news: of.props,
        olds: undefined,
        output: undefined,
        session: { note: () => Effect.void },
        bindings: [],
      }),
    of
  ).then((exit) => ({ ok: Exit.isSuccess(exit), exit }));
