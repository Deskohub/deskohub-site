import { createHash } from "node:crypto";
import {
  previewEnvironmentResources,
  previewEnvironmentSecretId,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import * as Redacted from "effect/Redacted";
import type { PreviewDeploymentAccess } from "./preview-deployment-revocation";
import { revokePreviewDeploymentAccess } from "./preview-iam-revocation";

export const prNumber = 1878;
export const sibling = 1879;
export const deploymentId = "dpl_Synthetic1878";
export const otherDeployment = "dpl_Synthetic1879";
export const token = "synthetic-access-token";
export const original = "AQID";
export const next = "bmV4dA==";
export const accessor = "roles/secretmanager.secretAccessor";

const projectNumber = "759037106024";
const versionQuery = "?options.requestedPolicyVersion=3";

const resourcesOf = (pr: number) =>
  previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber: pr,
  });

export const runtimeMember = (account: "api" | "worker", pr = prNumber) =>
  `serviceAccount:${resourcesOf(pr).service_accounts[account]}`;

/** The deployment's federated principal, spelled out independently. */
export const principalOf = (deployment = deploymentId) =>
  `principal://iam.googleapis.com/projects/${projectNumber}/locations/global/workloadIdentityPools/workspace-vercel-deployments/subject/${deployment}`;

/** The deployment's runtime secret and its policy URLs, spelled out. */
export const secretOf = (deployment = deploymentId, pr = prNumber) => {
  const hash = createHash("sha256").update(deployment).digest("hex");
  const secretId = previewEnvironmentSecretId(
    resourcesOf(pr).environment_id,
    `runtime-${hash}`
  );
  const resourceUrl = `https://secretmanager.googleapis.com/v1/projects/${projectNumber}/secrets/${secretId}`;
  return {
    secretId,
    resourceUrl,
    getUrl: `${resourceUrl}:getIamPolicy${versionQuery}`,
    setUrl: `${resourceUrl}:setIamPolicy`,
  };
};

export const services = (pr = prNumber) => [
  runtimeMember("api", pr),
  runtimeMember("worker", pr),
];

const none: ReadonlyArray<string> = [];

/** The accessor members each phase starts and ends with. */
export const membersOf = (remove: PreviewDeploymentAccess) =>
  remove === "frontend"
    ? { before: [...services(), principalOf()], after: services() }
    : { before: services(), after: none };

export const accessorBindings = (members: ReadonlyArray<string>) =>
  members.length === 0 ? [] : [{ role: accessor, members }];

export const policy = <X>(
  members: ReadonlyArray<string>,
  etag = original,
  extra?: X
) => ({
  version: 1,
  etag,
  bindings: accessorBindings(members),
  ...extra,
});

export const before = (remove: PreviewDeploymentAccess) =>
  policy(membersOf(remove).before);
export const after = (remove: PreviewDeploymentAccess) =>
  policy(membersOf(remove).after, next);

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
  remove: PreviewDeploymentAccess,
  answers: ReadonlyArray<Answer>,
  overrides?: O
) => {
  const log: string[] = [];
  const server = google(answers, log);
  let asked = 0;
  const valid = {
    prNumber,
    deploymentId,
    remove,
    policyEtag: original,
    accessToken: Redacted.make(token),
    request: server.request,
    authorize: async () => {
      asked += 1;
      log.push("authorize");
      return true;
    },
  };
  return revokePreviewDeploymentAccess(
    Object.assign({}, valid, overrides)
  ).then((result) => ({
    result,
    calls: server.calls,
    log,
    asked: () => asked,
  }));
};

export const success = (remove: PreviewDeploymentAccess) => [
  json(200, before(remove)),
  json(200, after(remove)),
  json(200, after(remove)),
];
