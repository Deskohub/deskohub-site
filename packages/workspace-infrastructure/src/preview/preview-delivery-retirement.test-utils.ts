// Lightweight synthetic Alchemy stage and Secret Manager HTTP fixture for
// focused database-secret and settings-secret grant/removal contract tests.

import * as IAM from "@alchemy.run/gcp/IAM";
import { Secret } from "@alchemy.run/gcp/SecretManager";
import {
  previewAccountLogicalIds,
  previewDeliveryGrantProps,
  previewDeliverySteps,
  previewEnvironmentSecretId,
  previewFoundationSecrets,
  previewSandboxProjectNumber,
} from "@deskohub/workspace-cloud-run/preview-environment";
import type { ResourceState } from "alchemy/State/ResourceState";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import {
  bindingsOf,
  fixtureOf,
  prNumber as primaryPr,
  resourcesOf,
  sibling as siblingPr,
} from "./preview-delivery-revocation.test-utils";
import { previewEnvironmentTarget } from "./preview-environment-target";
import { initialServiceBindings } from "./preview-initial-services.test-utils";
import type { PreviewProviderInput } from "./preview-provider-http";
import {
  type SyntheticStorage,
  syntheticStorage,
  syntheticToken,
} from "./preview-registry-state.test-utils";
import {
  bucket,
  prefixOf,
  rowKeyOf,
  rowValue,
} from "./preview-retirement-state.test-utils";

export { primaryPr, siblingPr };

export type SecretStepId =
  | "database-access"
  | "database-secret"
  | "settings-access"
  | "settings-secret";

type SecretPurpose = keyof typeof previewFoundationSecrets;
type PreviewResources = ReturnType<typeof resourcesOf>;

export interface PolicyRecord {
  etag: string;
  version: 1;
  bindings: Array<{ role: string; members: Array<string> }>;
}

const accountRoles = [
  "api",
  "worker",
  "tasks-invoker",
  "scheduler-invoker",
  "frontend-invoker",
] as const;

const remainingIdsFrom = (fromStepId: SecretStepId) => {
  const index = previewDeliverySteps.findIndex(
    (step) => step.id === fromStepId
  );
  if (index < 0) throw new Error(`Unknown delivery step: ${fromStepId}`);
  return previewDeliverySteps
    .slice(index)
    .flatMap(({ rows }) => rows.map(({ logicalId }) => logicalId));
};

const downstreamIn = (ids: ReadonlyArray<string>, id: string) =>
  previewDeliverySteps
    .flatMap(({ rows }) => rows)
    .filter(
      ({ logicalId, parents }) =>
        ids.includes(logicalId) && parents.includes(id)
    )
    .map(({ logicalId }) => logicalId);

const buildRow = (
  logicalId: string,
  resourceType: string,
  downstream: ReadonlyArray<string>,
  props: ResourceState["props"],
  attr: ResourceState["attr"]
) => ({ ...rowValue(logicalId, downstream), resourceType, props, attr });

const secretRow = (
  resources: PreviewResources,
  purpose: SecretPurpose,
  downstream: ReadonlyArray<string>,
  etag: string
) => {
  const logicalId = previewFoundationSecrets[purpose].secret;
  const secretId = previewEnvironmentSecretId(
    resources.environment_id,
    purpose
  );
  const numberedName = `projects/${previewSandboxProjectNumber}/secrets/${secretId}`;
  const attr = {
    secretId,
    project: resources.project,
    name: numberedName,
    etag,
  };
  return {
    logicalId,
    secretId,
    numberedName,
    url: `https://secretmanager.googleapis.com/v1/projects/${resources.project}/secrets/${secretId}`,
    attr,
    row: buildRow(
      logicalId,
      Secret.Type,
      downstream,
      {
        secretId,
        replication: {
          userManaged: { replicas: [{ location: resources.region }] },
        },
      },
      attr
    ),
  };
};

const base64Etag = (label: string) => Buffer.from(label).toString("base64");

const notFound = (message: string) =>
  Response.json(
    { error: { code: 404, status: "NOT_FOUND", message } },
    { status: 404 }
  );

const decodeSetPolicy = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      policy: Schema.Struct({
        etag: Schema.String,
        bindings: Schema.optionalKey(
          Schema.Array(
            Schema.Struct({
              role: Schema.String,
              members: Schema.Array(Schema.String),
            })
          )
        ),
        version: Schema.optionalKey(Schema.Literal(1)),
      }),
    })
  )
);

const decodeRowSummary = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      status: Schema.String,
      downstream: Schema.Array(Schema.String),
    })
  )
);

export const snapshotPrefix = (storage: SyntheticStorage, prefix: string) =>
  [...storage.objects.entries()]
    .filter(([key]) => key.startsWith(prefix))
    .map(([key, value]): [string, { generation: string; text: string }] => [
      key,
      { generation: value.generation, text: value.text },
    ]);

/**
 * Seeds the Alchemy state rows and Secret Manager endpoints needed to test a
 * `database-access`, `database-secret`, `settings-access` or `settings-secret`
 * retirement step, plus an optional sibling PR row for cross-PR isolation.
 */
export const createSecretDeliveryStage = async ({
  prNumber = primaryPr,
  fromStepId,
  sharedStorage,
  seedSibling = true,
}: {
  readonly prNumber?: number;
  readonly fromStepId: SecretStepId;
  readonly sharedStorage?: SyntheticStorage;
  readonly seedSibling?: boolean;
}) => {
  const storage = sharedStorage ?? syntheticStorage(bucket);
  const bindings = initialServiceBindings(prNumber);
  const target = await Effect.runPromise(previewEnvironmentTarget(bindings));
  const { resources } = target.desired;
  const prefix = prefixOf(prNumber);
  const otherPr = prNumber === siblingPr ? primaryPr : siblingPr;
  const siblingPrefix = prefixOf(otherPr);

  if (seedSibling) {
    const siblingResources = resourcesOf(otherPr);
    const siblingSecret = secretRow(
      siblingResources,
      "settings",
      [],
      `"sibling-settings-etag-${siblingResources.pr_number}"`
    );
    storage.put(
      rowKeyOf(siblingSecret.logicalId, otherPr),
      JSON.stringify(siblingSecret.row)
    );
  }
  const initialSibling = snapshotPrefix(storage, siblingPrefix);

  const ids = remainingIdsFrom(fromStepId);
  const idSet = new Set(ids);
  const generations: Record<string, string> = {};

  const putRow = (logicalId: string, row: ReturnType<typeof buildRow>) => {
    if (!idSet.has(logicalId)) return;
    generations[logicalId] = storage.put(
      rowKeyOf(logicalId, prNumber),
      JSON.stringify(row)
    ).generation;
  };

  // Retained service account rows so Alchemy plans surviving rows as noops.
  for (const role of accountRoles) {
    const logicalId = previewAccountLogicalIds[role];
    const email = resources.service_accounts[role];
    const accountId = email.slice(0, email.indexOf("@"));
    putRow(
      logicalId,
      buildRow(
        logicalId,
        IAM.ServiceAccount.Type,
        downstreamIn(ids, logicalId),
        { accountId, project: resources.project },
        {
          accountId,
          email,
          project: resources.project,
          name: `projects/${resources.project}/serviceAccounts/${email}`,
        }
      )
    );
  }

  // Foundation secrets (database & settings) and their Secret Manager IAM policies.
  const policiesByResource = new Map<string, PolicyRecord>();
  let policyRevision = 0;

  const seedSecret = (purpose: SecretPurpose) => {
    const { secret: logicalId, accessors } = previewFoundationSecrets[purpose];
    const etag = `"${purpose}-secret-etag-${prNumber}"`;
    const seeded = secretRow(
      resources,
      purpose,
      downstreamIn(ids, logicalId),
      etag
    );
    putRow(logicalId, seeded.row);
    const hasAccessors = Object.values(accessors).some((id) => idSet.has(id));
    const fixture = fixtureOf(purpose, prNumber);
    const policy: PolicyRecord = {
      etag: base64Etag(`${purpose}-policy-${prNumber}`),
      version: 1,
      bindings: hasAccessors
        ? bindingsOf(fixture.grants).map(({ role, members }) => ({
            role,
            members: [...members],
          }))
        : [],
    };
    policiesByResource.set(fixture.resourceUrl, policy);
    return {
      secretId: seeded.secretId,
      numberedName: seeded.numberedName,
      url: seeded.url,
      etag,
      bodyText: JSON.stringify(seeded.attr),
      present: idSet.has(logicalId),
      policy,
    };
  };

  const secrets = {
    database: seedSecret("database"),
    settings: seedSecret("settings"),
  };
  const secretList = [secrets.database, secrets.settings];

  // Delivery grant rows (database accessors, settings accessors, retained tasks-invocation grants).
  for (const { logicalId, props } of previewDeliveryGrantProps(
    resources,
    previewSandboxProjectNumber
  )) {
    putRow(
      logicalId,
      buildRow(
        logicalId,
        IAM.Member.Type,
        downstreamIn(ids, logicalId),
        props,
        props
      )
    );
  }

  const gcpCalls: Array<{
    readonly method: string;
    readonly url: string;
    readonly body: string | undefined;
  }> = [];
  let intercept:
    | ((
        url: URL,
        init: RequestInit
      ) => Response | undefined | Promise<Response | undefined>)
    | undefined;

  const request: PreviewProviderInput["request"] = async (href, init = {}) => {
    const url = new URL(href);
    const hooked = await intercept?.(url, init);
    if (hooked) return hooked;
    if (url.hostname === "storage.googleapis.com") {
      return storage.request(href, init);
    }
    const method = (init.method ?? "GET").toUpperCase();
    const body = Schema.is(Schema.String)(init.body) ? init.body : undefined;
    gcpCalls.push({ method, url: href, body });

    const policyMatch = /^(.*):(getIamPolicy|setIamPolicy)$/.exec(
      `${url.origin}${url.pathname}`
    );
    if (policyMatch) {
      const [, resourceUrl = "", action = ""] = policyMatch;
      const policy = policiesByResource.get(resourceUrl);
      if (!policy) return notFound("missing");
      if (action === "getIamPolicy") return Response.json(policy);
      const parsed = decodeSetPolicy(body ?? "{}");
      if (Option.isNone(parsed) || parsed.value.policy.etag !== policy.etag) {
        return Response.json(
          { error: { code: 409, status: "ABORTED", message: "etag mismatch" } },
          { status: 409 }
        );
      }
      policyRevision += 1;
      policy.etag = base64Etag(`revoked-${prNumber}-${policyRevision}`);
      policy.bindings = (parsed.value.policy.bindings ?? []).map((binding) => ({
        role: binding.role,
        members: [...binding.members],
      }));
      return Response.json(policy);
    }

    if (method === "GET") {
      const targetUrl = `${url.origin}${url.pathname}`;
      const secret = secretList.find((item) => item.url === targetUrl);
      if (secret?.present) {
        return new Response(secret.bodyText, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return notFound("gone");
    }

    return notFound("unhandled");
  };

  const object = (logicalId: string) =>
    storage.objects.get(rowKeyOf(logicalId, prNumber));

  const rowSummary = (logicalId: string) => {
    const entry = object(logicalId);
    if (!entry) throw new Error(`Missing state row ${logicalId}`);
    const decoded = decodeRowSummary(entry.text);
    if (Option.isNone(decoded)) {
      throw new Error(`Malformed state row ${logicalId}`);
    }
    return decoded.value;
  };

  return {
    bindings,
    target,
    storage,
    prefix,
    generations,
    accessToken: Redacted.make(syntheticToken),
    request,
    gcpCalls,
    secrets,
    object,
    rowSummary,
    rowWrites: () =>
      storage.calls
        .filter(
          (call) =>
            call.method === "POST" &&
            !call.url.searchParams.get("name")?.endsWith("__lease__.json")
        )
        .map((call) => call.url.href),
    setHook: (hook: typeof intercept) => {
      intercept = hook;
    },
    siblingSnapshot: () => initialSibling,
    currentSibling: () => snapshotPrefix(storage, siblingPrefix),
  };
};

export type SyntheticSecretStage = Awaited<
  ReturnType<typeof createSecretDeliveryStage>
>;

/** Patches a JSON row string with shallow overrides, for negative tests. */
export const mutateRowJson = <T>(text: string, overrides: T): string =>
  JSON.stringify({ ...JSON.parse(text), ...overrides });
