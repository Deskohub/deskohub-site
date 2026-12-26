// A synthetic retiring deployment: the binding journal that installed its
// runtime secret, the original empty container row at its pinned generation
// and the secret's metadata. Every value is a stub; nothing reaches Google.
import {
  previewDeploymentSecret, previewEnvironmentSecretId, previewSandboxProject, previewSandboxProjectNumber,
  previewSandboxRegion,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { bindingConfirmedFor, bindingIntentFor } from "./deployment-binding-journal.test-utils.mjs";
import { deploymentBindingKey } from "./deployment-binding-record.mjs";
import { containerHistory } from "./deployment-container-history.test-utils.mjs";
import { accessToken as journalWorldToken, digest, encode, listBase, world } from "./drain-receipt.test-utils.mjs";
import { evidenceDigest } from "./inventory-evidence.mjs";
import { approvedRollout } from "./queue-retirement-inventory.mjs";

export const sandboxAccessToken = "synthetic-container-reader";
export const bindingJournalToken = "synthetic-binding-journal";
export const versionCreateTime = "2026-12-16T10:11:15.000000Z";
export const versionEtag = '"retiring-version-1"';
const intentCreatedAt = "2026-12-16T10:11:12.529Z";
const confirmedObservedAt = "2026-12-16T10:11:19.000Z";
const confirmedCreatedAt = "2026-12-16T10:11:19.500Z";

/** The application bindings of a deployment of `desired`, as the controller checked them. */
export const retiringBindingsFor = (desired, deploymentId, overrides = {}) => {
  const pr = desired.resources.pr_number;
  const approval = {
    repository_id: desired.resources.repository_id, pr_number: pr, head_sha: desired.version.head_sha,
    head_ref: desired.branch.head_ref, vercel_deployment_id: deploymentId,
    neon_project_id: "stub-project", neon_branch_id: `br-stub-${pr}`,
  };
  return {
    approval,
    rollout: approvedRollout(desired, { generation: "1690000000000001" }, approval, `sha256:${digest("1")}`),
    database: {
      secretId: previewEnvironmentSecretId(desired.environment_id, "database"), version: "1",
      endpoint: digest("2"), neonProjectId: approval.neon_project_id, neonBranchId: approval.neon_branch_id,
    },
    callback: { originDigest: digest("7") },
    ...overrides,
  };
};

/** Secret Manager metadata of version `version` of a deployment's runtime secret. */
export const versionBodyFor = (desired, deploymentId, overrides = {}, version = "1") => ({
  name: `${previewDeploymentSecret(desired.environment_id, deploymentId).name}/versions/${version}`,
  createTime: versionCreateTime,
  state: "ENABLED",
  replicationStatus: { userManaged: { replicas: [{ location: previewSandboxRegion }] } },
  etag: versionEtag,
  clientSpecifiedPayloadChecksum: true,
  ...overrides,
});

/**
 * A retiring deployment whose binding was fully installed. `hooks.secret`
 * may replace a Secret Manager reply. Each read is logged in `calls`.
 */
export function retiringWorld({ pr = 17, deploymentId = `dpl_retiring${pr}` } = {}) {
  const history = containerHistory({ pr, deploymentId });
  const { desired } = history;
  const bindings = retiringBindingsFor(desired, deploymentId);
  const created = new Map();
  const journal = world({ hooks: {
    metadata({ url }, entry) {
      const name = decodeURIComponent(url.pathname.split("/o/")[1]);
      if (entry.live && created.has(name)) {
        return Response.json({ name, bucket: url.pathname.split("/b/")[1].split("/")[0],
          generation: entry.live.generation, timeCreated: created.get(name) });
      }
    },
  } });
  const keyOf = (phase) => deploymentBindingKey(desired.environment_id, desired.version.head_sha, phase);
  const version = { version: "1", createTime: versionCreateTime, etag: versionEtag };
  const intent = bindingIntentFor(desired, {
    vercel_deployment_id: deploymentId, neon_branch_id: bindings.approval.neon_branch_id,
    secret_generation: history.original,
  });
  /** Store `entry` as the next generation of `phase`, created at `at`. */
  const store = (phase, entry, at) => {
    created.set(keyOf(phase), at);
    return journal.write(keyOf(phase), encode(entry));
  };
  const intentGeneration = store("intent", intent, intentCreatedAt);
  const confirmedFor = (overrides = {}) => bindingConfirmedFor(desired, {
    ...intent, phase: "confirmed", observed_at: confirmedObservedAt,
    intent_generation: intentGeneration, intent_digest: evidenceDigest(intent),
    version_digest: evidenceDigest(version), ...overrides,
  });
  const confirmed = confirmedFor();
  store("confirmed", confirmed, confirmedCreatedAt);

  const secretBase = `https://secretmanager.googleapis.com/v1/projects/${previewSandboxProject}/secrets/` +
    previewDeploymentSecret(desired.environment_id, deploymentId).secretId;
  const secretState = { listing: { versions: [versionBodyFor(desired, deploymentId)] },
    point: versionBodyFor(desired, deploymentId) };
  const hooks = {};
  const calls = [];
  const request = async (target, init) => {
    const url = new URL(target);
    const authorization = init?.headers?.Authorization;
    calls.push({ url: url.href, method: init?.method, body: init?.body, authorization });
    const answer = await hooks.before?.(url, calls.length);
    if (answer) return answer;
    if (url.href.startsWith("https://secretmanager.googleapis.com/")) {
      if (authorization !== `Bearer ${sandboxAccessToken}` || init.method !== "GET") throw new Error("refused");
      const reply = hooks.secret?.(url);
      if (reply) return reply;
      if (url.href === `${secretBase}/versions?pageSize=2`) return Response.json(secretState.listing);
      if (url.href === `${secretBase}/versions/1`) return Response.json(secretState.point);
      return Response.json({ error: { code: 404 } }, { status: 404 });
    }
    const name = url.href.startsWith(`${listBase}/`) ? decodeURIComponent(url.pathname.split("/o/")[1]) : "";
    if (url.searchParams.has("generation") && !name.startsWith("preview-runtime-bindings/")) {
      if (authorization !== `Bearer ${sandboxAccessToken}`) throw new Error("refused");
      return history.request(target, init);
    }
    if (authorization !== `Bearer ${bindingJournalToken}`) throw new Error("refused");
    return journal.request(target, { ...init, headers: { ...init.headers, Authorization: `Bearer ${journalWorldToken}` } });
  };
  const input = {
    desired, bindings, secret: { createTime: history.secret.createTime, etag: history.secret.etag },
    sandboxAccessToken, bindingJournalToken, request,
  };
  return {
    desired, deploymentId, bindings, history, journal, keyOf, intent, confirmed, confirmedFor, store, version,
    secretState, hooks, calls, request, input, projectNumber: previewSandboxProjectNumber,
  };
}
