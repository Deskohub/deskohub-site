import type * as IAM from "@alchemy.run/gcp/IAM";
import {
  previewDeploymentSecret,
  previewEnvironmentResources,
  previewEnvironmentSecretId,
  previewFrontendPool,
  previewSandboxProjectNumber,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";

import {
  type PreviewDeploymentAccessPhase,
  type PreviewDeploymentAccessRequest,
  previewDeploymentAccessProvider,
} from "./preview-deployment-access";
import { syntheticDeploymentId as deploymentId } from "./preview-deployment-secret.test-utils";
import {
  etagOf,
  type PolicyBody,
  reconcileGrants,
} from "./preview-foundation-policy.test-utils";

export const prNumber = 1878;
export { deploymentId };
export const otherDeploymentId = "dpl_SyntheticOther1878";
// The token the installed provider's test environment sends.
export const token = "synthetic-access-token";
export const versionQuery = "?options.requestedPolicyVersion=3";
export const accessor = "roles/secretmanager.secretAccessor";
/** The secret's policy etag, as freshly read before the phase. */
export const policyEtag = etagOf("deployment-access");

export interface Grant {
  readonly id: string;
  readonly props: IAM.MemberProps;
}

const secretHost = "https://secretmanager.googleapis.com/v1";

/** The policy URLs of one secret name. */
const urlsOf = (name: string) => ({
  name,
  get: `${secretHost}/${name}:getIamPolicy${versionQuery}`,
  set: `${secretHost}/${name}:setIamPolicy`,
});

/** One deployment secret's URLs and the grants its phases may add. */
export const contractOf = (pr: number, deployment = deploymentId) => {
  const resources = previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber: pr,
  });
  const identity = previewDeploymentSecret(
    resources.environment_id,
    deployment
  );
  const urls = urlsOf(
    `projects/${previewSandboxProjectNumber}/secrets/${identity.secretId}`
  );
  const grant = (id: string, member: string): Grant => ({
    id,
    props: {
      kind: "secretmanager.secret",
      name: urls.name,
      role: accessor,
      member,
    },
  });
  const members = {
    api: `serviceAccount:${resources.service_accounts.api}`,
    worker: `serviceAccount:${resources.service_accounts.worker}`,
    frontend: `principal://iam.googleapis.com/${previewFrontendPool}/subject/${deployment}`,
  };
  return {
    ...urls,
    resources,
    members,
    grants: {
      api: grant(identity.logicalIds.api, members.api),
      worker: grant(identity.logicalIds.worker, members.worker),
      frontend: grant(identity.logicalIds.frontend, members.frontend),
    },
  };
};

export const contract = contractOf(prNumber);
/** Another deployment of the same PR. */
export const otherDeployment = contractOf(prNumber, otherDeploymentId);
/** The sibling PR at the same deployment ID. */
export const sibling = contractOf(prNumber + 1);
/** The PR's database secret, which the same runtimes may read. */
export const database = urlsOf(
  `projects/${previewSandboxProjectNumber}/secrets/${previewEnvironmentSecretId(
    contract.resources.environment_id,
    "database"
  )}`
);

/** The policy a phase starts from: empty, or both runtime readers. */
export const initialPolicy = (
  phase: PreviewDeploymentAccessPhase,
  contractFor = contract
): PolicyBody =>
  phase === "services"
    ? { version: 1, etag: policyEtag }
    : {
        version: 1,
        etag: policyEtag,
        bindings: [
          {
            role: accessor,
            members: [contractFor.members.api, contractFor.members.worker],
          },
        ],
      };

type Target = "own" | "other" | "sibling" | "database";
export interface Call {
  readonly kind: "get" | "set";
  readonly index: number;
}
type Answer = { readonly status: number; readonly text: string };

/**
 * Synthetic Secret Manager IAM for this deployment's secret, another
 * deployment's, the sibling PR's and the database secret. Each starts at
 * the phase's policy, every set under the current etag moves it to a new
 * etag, a stale one conflicts, and `answer` may replace this secret's
 * responses or throw to lose a reply.
 */
export const syntheticGoogle = (
  phase: PreviewDeploymentAccessPhase,
  options: {
    readonly initial?: PolicyBody;
    readonly answer?: (
      call: Call,
      normal: PolicyBody
    ) => PolicyBody | Answer | undefined;
  } = {}
) => {
  const targets: ReadonlyArray<readonly [Target, ReturnType<typeof urlsOf>]> = [
    ["own", contract],
    ["other", otherDeployment],
    ["sibling", sibling],
    ["database", database],
  ];
  // The database secret starts like this deployment's own secret.
  const readersOf = {
    own: contract,
    other: otherDeployment,
    sibling,
    database: contract,
  };
  const policies = new Map<Target, PolicyBody>(
    targets.map(([target]) => [
      target,
      target === "own" && options.initial
        ? options.initial
        : initialPolicy(phase, readersOf[target]),
    ])
  );
  const log: Array<{ method: string; url: string; body: string }> = [];
  const counts = new Map<string, number>();
  let writes = 0;
  const request = async (url: string, init: RequestInit) => {
    const body = await new Request(url, init).text();
    log.push({ method: String(init.method), url, body });
    const found = targets.flatMap(([target, urls]) =>
      (["get", "set"] as const)
        .filter((kind) => urls[kind] === url)
        .map((kind) => [target, kind] as const)
    );
    const [route] = found;
    if (!route) return Response.json({}, { status: 404 });
    const [target, kind] = route;
    const index = counts.get(`${target} ${kind}`) ?? 0;
    counts.set(`${target} ${kind}`, index + 1);
    let normal = policies.get(target) ?? {};
    if (kind === "set") {
      const sent: PolicyBody = JSON.parse(body).policy;
      if (sent.etag !== normal.etag)
        return Response.json(
          { error: { code: 409, status: "ABORTED" } },
          { status: 409 }
        );
      writes += 1;
      normal = {
        version: 1,
        etag: etagOf(`access-write-${writes}`),
        bindings: sent.bindings ?? [],
      };
      policies.set(target, normal);
    }
    const answer =
      target === "own" ? options.answer?.({ kind, index }, normal) : undefined;
    if (answer !== undefined && "status" in answer)
      return new Response(answer.text, { status: answer.status });
    const sent = answer ?? normal;
    if (kind === "set") policies.set(target, sent);
    return Response.json(sent);
  };
  return {
    request,
    log,
    policy: (target: Target = "own") => policies.get(target),
  };
};

export const inputOf = (
  phase: PreviewDeploymentAccessPhase,
  request: PreviewDeploymentAccessRequest["request"],
  authorize: PreviewDeploymentAccessRequest["authorize"]
): PreviewDeploymentAccessRequest => ({
  prNumber,
  deploymentId,
  phase,
  policyEtag,
  accessToken: Redacted.make(token),
  request,
  authorize,
});

export const reconcile = (
  fetch: typeof globalThis.fetch,
  grants: ReadonlyArray<Grant>
) =>
  reconcileGrants(
    fetch,
    grants.map((g) => [g.id, g.props] as const)
  ).then(Exit.isSuccess);

/** A provider over a synthetic Google that records each permission asked. */
export const setup = (
  phase: PreviewDeploymentAccessPhase,
  options: Parameters<typeof syntheticGoogle>[1] & {
    readonly allowed?: (id: string) => Promise<boolean>;
  } = {}
) => {
  const google = syntheticGoogle(phase, options);
  const asked: string[] = [];
  const provider = previewDeploymentAccessProvider(
    inputOf(phase, google.request, async (id) => {
      asked.push(id);
      return options.allowed ? options.allowed(id) : true;
    })
  );
  if (!provider) throw new Error("expected a provider");
  const send = (url: string, init: RequestInit = {}) =>
    provider.fetch(url, {
      ...init,
      headers: { authorization: `Bearer ${token}` },
    });
  return {
    google,
    asked,
    provider,
    send,
    reconcile: (grants: ReadonlyArray<Grant>) =>
      reconcile(provider.fetch, grants),
  };
};
