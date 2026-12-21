import { Credentials, GcpEnvironment } from "@alchemy.run/gcp";
import * as IAM from "@alchemy.run/gcp/IAM";
import {
  previewAccountLogicalIds,
  previewCloudTasksAgent,
  previewEnvironmentResources,
  previewEnvironmentSecretId,
  previewFoundationSecrets,
  previewQueueInvokerGrantLogicalIds,
  previewSandboxProject,
  previewSandboxProjectNumber,
  previewSandboxRegion,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { type ProviderService, tryFindProviderByType } from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import {
  type PreviewFoundationPolicy,
  previewFoundationPolicy,
} from "./preview-foundation-policy";

export const prNumber = 1878;

const resources = previewEnvironmentResources({
  repositoryId: deskohubRepositoryId,
  prNumber,
});
const otherResources = previewEnvironmentResources({
  repositoryId: deskohubRepositoryId,
  prNumber: prNumber + 1,
});
export const accounts = resources.service_accounts;
export const otherAccounts = otherResources.service_accounts;
export const secretId = previewEnvironmentSecretId(
  resources.environment_id,
  "database"
);
export const settingsSecretId = previewEnvironmentSecretId(
  resources.environment_id,
  "settings"
);

/** Resource names exactly as the provider receives them. */
export const secretName = `projects/${previewSandboxProjectNumber}/secrets/${secretId}`;
export const settingsSecretName = `projects/${previewSandboxProjectNumber}/secrets/${settingsSecretId}`;
export const invokerName = `projects/${previewSandboxProject}/serviceAccounts/${accounts["tasks-invoker"]}`;

const secretBase = `https://secretmanager.googleapis.com/v1/${secretName}`;
const settingsSecretBase = `https://secretmanager.googleapis.com/v1/${settingsSecretName}`;
const invokerBase = `https://iam.googleapis.com/v1/${invokerName}`;
const versionQuery = "?options.requestedPolicyVersion=3";

export const urls = {
  secretGet: `${secretBase}:getIamPolicy${versionQuery}`,
  secretSet: `${secretBase}:setIamPolicy`,
  settingsSecretGet: `${settingsSecretBase}:getIamPolicy${versionQuery}`,
  settingsSecretSet: `${settingsSecretBase}:setIamPolicy`,
  invokerGet: `${invokerBase}:getIamPolicy${versionQuery}`,
  invokerSet: `${invokerBase}:setIamPolicy`,
} as const;

export const members = {
  api: `serviceAccount:${accounts.api}`,
  worker: `serviceAccount:${accounts.worker}`,
  agent: previewCloudTasksAgent,
} as const;

export const roles = {
  accessor: "roles/secretmanager.secretAccessor",
  actAs: "roles/iam.serviceAccountUser",
  tokenCreator: "roles/iam.serviceAccountTokenCreator",
} as const;

export const parents = {
  secret: previewFoundationSecrets.database.secret,
  settingsSecret: previewFoundationSecrets.settings.secret,
  invoker: previewAccountLogicalIds["tasks-invoker"],
} as const;

/** The seven direct grants, as the foundation declares them. */
export const grants = {
  [previewFoundationSecrets.database.accessors.api]: {
    kind: "secretmanager.secret",
    name: secretName,
    role: roles.accessor,
    member: members.api,
  },
  [previewFoundationSecrets.database.accessors.worker]: {
    kind: "secretmanager.secret",
    name: secretName,
    role: roles.accessor,
    member: members.worker,
  },
  [previewFoundationSecrets.settings.accessors.api]: {
    kind: "secretmanager.secret",
    name: settingsSecretName,
    role: roles.accessor,
    member: members.api,
  },
  [previewFoundationSecrets.settings.accessors.worker]: {
    kind: "secretmanager.secret",
    name: settingsSecretName,
    role: roles.accessor,
    member: members.worker,
  },
  [previewQueueInvokerGrantLogicalIds.actAs.api]: {
    kind: "iam.serviceAccount",
    name: invokerName,
    role: roles.actAs,
    member: members.api,
  },
  [previewQueueInvokerGrantLogicalIds.actAs.worker]: {
    kind: "iam.serviceAccount",
    name: invokerName,
    role: roles.actAs,
    member: members.worker,
  },
  [previewQueueInvokerGrantLogicalIds.tokenCreator]: {
    kind: "iam.serviceAccount",
    name: invokerName,
    role: roles.tokenCreator,
    member: members.agent,
  },
} as const satisfies Record<string, IAM.MemberProps>;

export type GrantId = keyof typeof grants;

export const grantIds = [
  "PreviewEnvironmentDatabaseSecretAccessorApi",
  "PreviewEnvironmentDatabaseSecretAccessorWorker",
  "PreviewEnvironmentSettingsSecretAccessorApi",
  "PreviewEnvironmentSettingsSecretAccessorWorker",
  "PreviewEnvironmentTasksInvokerActAsApi",
  "PreviewEnvironmentTasksInvokerActAsWorker",
  "PreviewEnvironmentTasksInvokerTokenCreator",
] as const satisfies ReadonlyArray<GrantId>;

export const parentOfGrant = (id: GrantId) => {
  const target = grants[id];
  if (target.kind === "iam.serviceAccount") return parents.invoker;
  return target.name === settingsSecretName
    ? parents.settingsSecret
    : parents.secret;
};

export interface Binding {
  readonly role: string;
  readonly members: ReadonlyArray<string>;
  readonly condition?: { readonly expression: string; readonly title?: string };
  readonly extra?: number;
}

/** A policy as Google or the provider may send it, malformed included. */
export interface PolicyBody {
  readonly etag?: string | number;
  readonly version?: number | string;
  readonly bindings?: ReadonlyArray<Binding>;
  readonly auditConfigs?: ReadonlyArray<never>;
}

/** A distinct canonical base64 etag for `seed`. */
export const etagOf = (seed: string) =>
  Buffer.from(`synthetic-${seed}`).toString("base64");

export const freshEtag = "ACAB";

interface GoogleCall {
  readonly resource: "secret" | "settingsSecret" | "invoker";
  readonly kind: "get" | "set";
  /** The calls of this resource and kind before this one. */
  readonly index: number;
}

interface GoogleAnswer {
  readonly status: number;
  readonly text: string;
}

/**
 * Synthetic Google IAM for the three resources: each policy starts as given,
 * every accepted set moves it to a fresh etag at version 1, and `answer`
 * may replace any response.
 */
const syntheticGoogle = (
  options: {
    readonly initial?: Partial<Record<GoogleCall["resource"], PolicyBody>>;
    readonly answer?: (
      call: GoogleCall,
      normal: PolicyBody
    ) => PolicyBody | GoogleAnswer | undefined;
  } = {}
) => {
  const fresh: PolicyBody = { etag: freshEtag };
  const policies = {
    secret: options.initial?.secret ?? fresh,
    settingsSecret: options.initial?.settingsSecret ?? fresh,
    invoker: options.initial?.invoker ?? fresh,
  };
  const counts = new Map<string, number>();
  let writes = 0;
  /** The etag each resource's last accepted write moved it to. */
  const written = { secret: "", settingsSecret: "", invoker: "" };
  const log: Array<{ method: string; url: string; body: string }> = [];

  const handle = (request: {
    readonly url: string;
    readonly method: string;
    readonly body: string;
  }): GoogleAnswer => {
    log.push({ ...request });
    const route = (
      [
        ["secret", "get", urls.secretGet],
        ["secret", "set", urls.secretSet],
        ["settingsSecret", "get", urls.settingsSecretGet],
        ["settingsSecret", "set", urls.settingsSecretSet],
        ["invoker", "get", urls.invokerGet],
        ["invoker", "set", urls.invokerSet],
      ] as const
    ).find(([, , url]) => url === request.url);
    if (route === undefined) return { status: 404, text: "{}" };
    const [resource, kind] = route;
    const key = `${resource} ${kind}`;
    const index = counts.get(key) ?? 0;
    counts.set(key, index + 1);
    let normal = policies[resource];
    if (kind === "set") {
      const sent: PolicyBody = JSON.parse(request.body).policy;
      if (sent.etag !== normal.etag) return { status: 409, text: "{}" };
      writes += 1;
      written[resource] = etagOf(`write-${writes}`);
      normal = {
        version: 1,
        etag: written[resource],
        bindings: sent.bindings ?? [],
      };
    }
    const answer = options.answer?.({ resource, kind, index }, normal);
    if (answer !== undefined && "status" in answer) return answer;
    const body = answer ?? normal;
    if (kind === "set") policies[resource] = body;
    return { status: 200, text: JSON.stringify(body) };
  };

  return { handle, log, written };
};

type SyntheticGoogle = ReturnType<typeof syntheticGoogle>;

/**
 * The parent's IAM wrapper, as specified: it asks the policy, sends the
 * validated body once, and refuses the operation on anything but an
 * accepted 200.
 */
export const policyFetch = (
  policy: Pick<PreviewFoundationPolicy, "prepare">,
  google: Pick<SyntheticGoogle, "handle">,
  prepared: Array<{
    readonly parentId: string;
    readonly logicalId: string | undefined;
    readonly body: string | undefined;
  }> = []
) => {
  const send = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const body = await request.text();
    const step = policy.prepare({
      url: request.url,
      method: request.method,
      body,
    });
    if (step === undefined) throw new Error("Refused IAM request");
    prepared.push({
      parentId: step.parentId,
      logicalId: step.logicalId,
      body: step.body,
    });
    const answer = google.handle({
      url: request.url,
      method: request.method,
      body: step.body ?? "",
    });
    if (answer.status !== 200 || !step.accept(answer.text)) {
      throw new Error("Refused IAM response");
    }
    return new Response(answer.text, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return Object.assign(send, { preconnect: () => undefined });
};

const token = "synthetic-access-token";

/**
 * Runs `use` with the installed Alchemy IAM.Member provider over `fetch`,
 * moving the provider's retry clock forward.
 */
export const withMemberProvider = <A>(
  fetch: typeof globalThis.fetch,
  use: (
    provider: ProviderService<IAM.Member>
  ) => Effect.Effect<A, unknown, never>
) => {
  const run = Effect.gen(function* () {
    const found = yield* tryFindProviderByType<IAM.Member>(IAM.Member.Type);
    if (Option.isNone(found)) throw new Error("expected the provider");
    return yield* use(found.value);
  });
  return Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(Effect.exit(run));
      // The provider and client retry on their own clock; run it forward.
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
        Layer.mergeAll(IAM.MemberProvider(), TestClock.layer()).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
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
            )
          )
        )
      ),
      Effect.provideService(FetchHttpClient.Fetch, fetch)
    )
  );
};

/** Reconciles each grant in order with the installed Alchemy provider. */
export const reconcileGrants = (
  fetch: typeof globalThis.fetch,
  props: ReadonlyArray<readonly [string, IAM.MemberProps]>
) =>
  withMemberProvider(fetch, (provider) =>
    Effect.gen(function* () {
      for (const [id, news] of props) {
        yield* provider.reconcile({
          id,
          fqn: id,
          instanceId: `instance-${id}`,
          news,
          olds: undefined,
          output: undefined,
          session: { note: () => Effect.void },
          bindings: [],
        });
      }
    })
  );

/** A policy, the wrapper's log and its synthetic Google, for one deploy. */
export const foundationDeploy = (
  options: Parameters<typeof syntheticGoogle>[0] = {}
) => {
  const policy = previewFoundationPolicy(prNumber);
  const google = syntheticGoogle(options);
  const prepared: Parameters<typeof policyFetch>[2] = [];
  const fetch = policyFetch(policy, google, prepared);
  return {
    policy,
    google,
    prepared,
    reconcile: (ids: ReadonlyArray<GrantId>) =>
      reconcileGrants(
        fetch,
        ids.map((id) => [id, grants[id]] as const)
      ),
  };
};

export const permutations = <T>(items: ReadonlyArray<T>): T[][] =>
  items.length <= 1
    ? [[...items]]
    : items.flatMap((item, index) =>
        permutations([...items.slice(0, index), ...items.slice(index + 1)]).map(
          (rest) => [item, ...rest]
        )
      );
