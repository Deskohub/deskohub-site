import { expect } from "bun:test";
import {
  previewCloudTasksAgent,
  previewEnvironmentResources,
  previewEnvironmentSecretId,
  previewSandboxProjectNumber,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import * as Redacted from "effect/Redacted";
import type { PreviewDeliveryTarget } from "./preview-delivery-revocation";
import type { PreviewIamPolicyRequest } from "./preview-direct-grant-policy";
import { revokePreviewDelivery } from "./preview-iam-revocation";

export const prNumber = 1878;
export const sibling = 1879;
export const token = "synthetic-access-token";
export const original = "AQID";
export const next = "bmV4dA==";

export const deliveryTargets = [
  "tasks-worker",
  "scheduler-worker",
  "database",
  "settings",
  "tasks-invoker",
] as const satisfies ReadonlyArray<PreviewDeliveryTarget>;

export const roles = {
  invoker: "roles/run.invoker",
  accessor: "roles/secretmanager.secretAccessor",
  actAs: "roles/iam.serviceAccountUser",
  tokenCreator: "roles/iam.serviceAccountTokenCreator",
} as const;

export const resourcesOf = (pr: number) =>
  previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber: pr,
  });

const project = "deskohub-workspace-sandbox";
const location = `projects/${project}/locations/europe-west1`;
const versionQuery = "?options.requestedPolicyVersion=3";

export const accountMember = (
  account: keyof ReturnType<typeof resourcesOf>["service_accounts"],
  pr = prNumber
) => `serviceAccount:${resourcesOf(pr).service_accounts[account]}`;

/** One grant as a role and member. */
export type Grant = readonly [role: string, member: string];

/** Everything one delivery target names, spelled out independently. */
export interface DeliveryFixture {
  readonly resourceUrl: string;
  readonly getUrl: string;
  readonly setUrl: string;
  readonly readMethod: "GET" | "POST";
  /** The exact grants the first create writes, in declaration order. */
  readonly grants: ReadonlyArray<Grant>;
}

export const fixtureOf = (
  target: PreviewDeliveryTarget,
  pr = prNumber
): DeliveryFixture => {
  const r = resourcesOf(pr);
  const at = (resourceUrl: string) => ({
    resourceUrl,
    getUrl: `${resourceUrl}:getIamPolicy${versionQuery}`,
    setUrl: `${resourceUrl}:setIamPolicy`,
  });
  const api = accountMember("api", pr);
  const worker = accountMember("worker", pr);
  switch (target) {
    case "tasks-worker":
      return {
        ...at(
          `https://run.googleapis.com/v2/${location}/services/${r.services["tasks-worker"]}`
        ),
        readMethod: "GET",
        grants: [[roles.invoker, accountMember("tasks-invoker", pr)]],
      };
    case "scheduler-worker":
      return {
        ...at(
          `https://run.googleapis.com/v2/${location}/services/${r.services["scheduler-worker"]}`
        ),
        readMethod: "GET",
        grants: [[roles.invoker, accountMember("scheduler-invoker", pr)]],
      };
    case "database":
    case "settings":
      return {
        ...at(
          `https://secretmanager.googleapis.com/v1/projects/${previewSandboxProjectNumber}/secrets/${previewEnvironmentSecretId(r.environment_id, target)}`
        ),
        readMethod: "GET",
        grants: [
          [roles.accessor, api],
          [roles.accessor, worker],
        ],
      };
    case "tasks-invoker":
      return {
        ...at(
          `https://iam.googleapis.com/v1/projects/${project}/serviceAccounts/${r.service_accounts["tasks-invoker"]}`
        ),
        readMethod: "POST",
        grants: [
          [roles.actAs, api],
          [roles.actAs, worker],
          [roles.tokenCreator, previewCloudTasksAgent],
        ],
      };
  }
};

export interface Binding {
  readonly role: string;
  readonly members: ReadonlyArray<string>;
}

/** The grants as bindings, one per role in order of first appearance. */
export const bindingsOf = (grants: ReadonlyArray<Grant>): Binding[] => {
  const bindings: { role: string; members: string[] }[] = [];
  for (const [role, member] of grants) {
    const binding = bindings.find((b) => b.role === role);
    if (binding === undefined) bindings.push({ role, members: [member] });
    else binding.members.push(member);
  }
  return bindings;
};

export const policy = <X>(bindings: ReadonlyArray<unknown>, extra?: X) => ({
  version: 1,
  etag: original,
  bindings,
  ...extra,
});

export const granted = (target: PreviewDeliveryTarget, pr = prNumber) =>
  policy(bindingsOf(fixtureOf(target, pr).grants));

export const emptied = { version: 1, etag: next };

export const text = (status: number, body: string) =>
  new Response(body, {
    status,
    headers: { "content-type": "application/json" },
  });
export const json = <A>(status: number, value: A) =>
  text(status, JSON.stringify(value));

export type Answer = Response | (() => Response);

export interface Call {
  readonly url: string;
  readonly method: string | undefined;
  readonly headers: ReadonlyArray<ReadonlyArray<string>>;
  readonly body: unknown;
  readonly redirect: string | undefined;
}

/** A synthetic Google that answers in order and records every request. */
export const google = (answers: ReadonlyArray<Answer>, log: string[]) => {
  const calls: Call[] = [];
  const request = async (url: string, init: RequestInit) => {
    log.push(url.endsWith(":setIamPolicy") ? "set" : "get");
    calls.push({
      url,
      method: init.method,
      headers: [...new Headers(init.headers)],
      body: init.body,
      redirect: init.redirect,
    });
    const answer = answers[calls.length - 1];
    if (answer === undefined) throw new Error("unexpected request");
    return answer instanceof Response ? answer : answer();
  };
  return { calls, request };
};

export const run = <O>(
  target: PreviewDeliveryTarget,
  answers: ReadonlyArray<Answer>,
  overrides?: O
) => {
  const log: string[] = [];
  const server = google(answers, log);
  let asked = 0;
  const valid = {
    prNumber,
    target,
    policyEtag: original,
    accessToken: Redacted.make(token),
    request: server.request,
    authorize: async () => {
      asked += 1;
      log.push("authorize");
      return true;
    },
  };
  return revokePreviewDelivery(Object.assign({}, valid, overrides)).then(
    (result) => ({
      result,
      calls: server.calls,
      log,
      asked: () => asked,
    })
  );
};

export const success = (target: PreviewDeliveryTarget, pr = prNumber) => [
  json(200, granted(target, pr)),
  json(200, emptied),
  json(200, emptied),
];

/** A first-create policy as the provider's protected wrapper drives it. */
interface CreationPolicy {
  readonly prepare: (
    input: PreviewIamPolicyRequest
  ) => { readonly accept: (text: string) => boolean } | undefined;
}

/** One resource's stored policy in a synthetic Google. */
export interface StoredPolicy {
  etag: string;
  version?: 1;
  bindings: Binding[];
}

/**
 * Writes `grants` one at a time onto `stored` the way the installed provider
 * does, asking `creation` about every request, and expects it to allow each.
 */
export const createGrants = (
  creation: CreationPolicy,
  fixture: DeliveryFixture,
  grants: ReadonlyArray<Grant>,
  stored: StoredPolicy,
  etags: () => string
) => {
  const read = () => {
    const step = creation.prepare({
      url: fixture.getUrl,
      method: fixture.readMethod,
      body: "",
    });
    expect(step?.accept(JSON.stringify(stored))).toBe(true);
  };
  for (const [role, member] of grants) {
    read();
    const bindings = bindingsOf([
      ...stored.bindings.flatMap((b) =>
        b.members.map((m): Grant => [b.role, m])
      ),
      [role, member],
    ]);
    const body = JSON.stringify({
      policy: {
        // JSON drops an absent version, as the provider does.
        etag: stored.etag,
        version: stored.version,
        bindings,
      },
    });
    const step = creation.prepare({
      url: fixture.setUrl,
      method: "POST",
      body,
    });
    expect(step).toBeDefined();
    stored.etag = etags();
    stored.version = 1;
    stored.bindings = bindings;
    expect(step?.accept(JSON.stringify(stored))).toBe(true);
  }
  read();
};

/** Canonical base64 etags, distinct per call. */
export const etagCounter = () => {
  let n = 0;
  return () => {
    n += 1;
    return btoa(`synthetic-etag-${n}`);
  };
};
