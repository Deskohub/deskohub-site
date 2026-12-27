// Read-only provider inventory for on-demand Workspace previews.
//
// `planPreviewEnvironment` (packages/workspace-cloud-run) takes evidence only
// from `inventory.observe(desired)`, where `desired` comes from its own fresh
// read of the live PR. This inventory answers for the integration-owned
// frontend and database by running the pilot's own verifiers against the
// per-PR approval that binds them:
//
// - Vercel: the exact READY Git preview deployment, protected and immutable,
//   with a current successful GitHub deployment record (`verifyVercel`).
// - Neon: the exact non-default, non-primary integration branch with one
//   read-write endpoint, in the approved project (`verifyNeon`).
//
// It never reads the global pilot variables, never trusts a name without an
// approved ID and project, and only reads: the one write is Vercel's OAuth
// token exchange. Any failure is `unknown`, never `absent`, and carries a
// fixed reason rather than a provider message, which can hold an origin or a
// credential. Only after both checks pass may the sandbox readers inspect
// this PR's services, queues and image. A trusted, stable build record is mandatory.
import { isDeepStrictEqual } from "node:util";
import { verifiedDatabaseEndpoint } from "./discover-neon.mjs";
import { readBuildRecord } from "./build-record.mjs";
import { observeBuildAttempt } from "./build-attempt.mjs";
import { isObject, isString, present, unknown } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import { observePreviewServices } from "./cloud-run-inventory.mjs";
import { observePreviewQueues } from "./queue-inventory.mjs";
import { observePreviewImage } from "./image-inventory.mjs";
import {
  branchIdPattern,
  deploymentPattern,
  projectIdPattern,
  prNumberPattern,
  shaPattern,
  verifyNeon,
  verifyVercel,
} from "./target.mjs";

/** Credentials the verifiers need. Nothing else of the caller's env is read. */
export const previewProviderCredentialKeys = Object.freeze([
  "GH_TOKEN",
  "VERCEL_CLIENT_ID",
  "VERCEL_CLIENT_SECRET",
  "VERCEL_INSTALLATION_ID",
  "NEON_API_KEY",
]);

const repositoryIdPattern = /^[1-9][0-9]{0,19}$/;

const isNumeric = (pattern, value) =>
  (typeof value === "string" || typeof value === "number") &&
  pattern.test(String(value));

/**
 * @typedef {{
 *   repository_id: string | number,
 *   pr_number: string | number,
 *   head_sha: string,
 *   head_ref: string,
 *   vercel_deployment_id: string,
 *   neon_project_id: string,
 *   neon_branch_id: string,
 * }} PreviewProviderApproval
 * What an approval of one PR's preview binds: the repository, PR, exact head
 * and head ref, the exact Vercel deployment, and the integration-owned Neon
 * project and branch. The caller must take it from trusted approval state,
 * never from a request, PR text or PR code.
 */

/** @returns {PreviewProviderApproval | undefined} */
const readApproval = (value) =>
  isObject(value) &&
  isNumeric(repositoryIdPattern, value.repository_id) &&
  isNumeric(prNumberPattern, value.pr_number) &&
  typeof value.head_sha === "string" &&
  shaPattern.test(value.head_sha) &&
  isString(value.head_ref) &&
  isString(value.vercel_deployment_id) &&
  deploymentPattern.test(value.vercel_deployment_id) &&
  isString(value.neon_project_id) &&
  projectIdPattern.test(value.neon_project_id) &&
  isString(value.neon_branch_id) &&
  branchIdPattern.test(value.neon_branch_id)
    ? {
        repository_id: String(value.repository_id),
        pr_number: String(value.pr_number),
        head_sha: value.head_sha,
        head_ref: value.head_ref,
        vercel_deployment_id: value.vercel_deployment_id,
        neon_project_id: value.neon_project_id,
        neon_branch_id: value.neon_branch_id,
      }
    : undefined;

/** The scope a desired environment names, if it is coherent. */
const readDesired = (desired) => {
  const canonical = canonicalDesired(desired);
  if (!canonical) return undefined;
  return {
    canonical,
    repositoryId: canonical.resources.repository_id,
    prNumber: canonical.resources.pr_number,
    headSha: canonical.version.head_sha,
    headRef: canonical.branch.head_ref,
    neonBranchName: canonical.branch.neon_branch_name,
    serviceRoles: Object.keys(canonical.resources.services),
  };
};

/**
 * Picks the one approval of the desired PR and checks it binds the live head.
 * Returns the approval, or one reason that applies to both integrations.
 */
const approvalFor = (approvals, scope) => {
  if (approvals === undefined) return { reason: "approval-invalid" };
  const own = approvals.filter(
    (approval) =>
      approval.repository_id === scope.repositoryId &&
      approval.pr_number === scope.prNumber
  );
  if (own.length === 0) return { reason: "no-approval" };
  if (own.length > 1) return { reason: "approval-ambiguous" };
  const [approval] = own;
  if (
    approval.head_sha !== scope.headSha ||
    approval.head_ref !== scope.headRef
  ) {
    return { reason: "approval-stale" };
  }
  // A resource approved for two PRs belongs to neither.
  const shared = approvals.some(
    (other) =>
      other !== approval &&
      (other.vercel_deployment_id === approval.vercel_deployment_id ||
        (other.neon_project_id === approval.neon_project_id &&
          other.neon_branch_id === approval.neon_branch_id))
  );
  return shared ? { reason: "approval-ambiguous" } : { approval };
};

export const approvalSnapshot = (approvals) => {
  if (!Array.isArray(approvals)) return undefined;
  const parsed = Array.from(approvals, readApproval);
  return parsed.every(Boolean) ? parsed : undefined;
};

export const currentBuildApproval = (approvals, desired) => {
  const scope = readDesired(desired);
  return scope && approvalFor(approvalSnapshot(approvals), scope).approval;
};

const observeFrontend = async (approval, credentials, request) => {
  try {
    const verified = await verifyVercel(
      {
        number: Number(approval.pr_number),
        sha: approval.head_sha,
        deploymentId: approval.vercel_deployment_id,
      },
      { ...credentials, GIT_REF: approval.head_ref },
      request
    );
    if (verified?.deploymentId !== approval.vercel_deployment_id) {
      return unknown("vercel-unverified");
    }
    return present({
      deployment_id: verified.deploymentId,
      git_ref: approval.head_ref,
      commit_sha: approval.head_sha,
      ready: true,
    });
  } catch {
    return unknown("vercel-unverified");
  }
};

const observeDatabase = async (approval, credentials, request, branchName) => {
  try {
    const verified = await verifyNeon(
      {
        NEON_API_KEY: credentials.NEON_API_KEY,
        NEON_PROJECT_ID: approval.neon_project_id,
        APPROVED_NEON_BRANCH_ID: approval.neon_branch_id,
        GIT_REF: approval.head_ref,
      },
      request
    );
    const endpoint = verifiedDatabaseEndpoint(verified);
    if (!endpoint || verified?.branchId !== approval.neon_branch_id) {
      return unknown("neon-unverified");
    }
    // Ownership rests on the approved integration project and branch ID that
    // Neon confirmed together with the name, never on the name alone.
    return present({
      branch_id: verified.branchId,
      database_endpoint: endpoint,
      branch_name: branchName,
      integration_owned: true,
    });
  } catch {
    return unknown("neon-unverified");
  }
};

// A completed run can leave a claim behind after a crash. Only a trusted
// writer can release it. Never assume a terminal attempt made the slot idle.
const buildEvidence = async (before, source, githubToken) => {
  if (source.workflowId === undefined) return unknown("not-inventoried");
  if (!before) return unknown("build-record-unverified");
  const { claim, generation } = before;
  const status = claim === null ? "idle" : await observeBuildAttempt({
    claim, githubToken, request: source.request,
  });
  const after = await readBuildRecord(source);
  if (!after) return unknown("build-record-unverified");
  if (!isDeepStrictEqual(before, after)) return unknown("build-record-changed");
  if (status === "idle") return present({ generation, in_flight: [] });
  if (status !== "active") {
    return unknown(status === "completed" ? "build-release-pending" : "build-attempt-unverified");
  }
  return present({
    generation,
    in_flight: [{ environment_id: claim.environment_id, head_sha: claim.head_sha }],
  });
};

/**
 * A read-only {@link import("../../../packages/workspace-cloud-run/src/preview-environment-plan.mjs").PreviewEnvironmentInventory}
 * over Vercel, Neon and the sandbox.
 * @param {{
 *   approvals: readonly PreviewProviderApproval[],
 *   credentials: Record<string, string | undefined>,
 *   sandboxAccessToken?: string,
 *   buildWorkflowId?: string,
 *   request?: typeof fetch,
 * }} options
 */
export const previewProviderInventory = ({
  approvals,
  credentials,
  sandboxAccessToken,
  buildWorkflowId,
  request = fetch,
}) => {
  // Snapshot both, so later changes by the caller cannot alter the evidence.
  const snapshot = approvalSnapshot(approvals);
  const picked = Object.fromEntries(
    previewProviderCredentialKeys.map((key) => [key, credentials?.[key]])
  );

  return {
    observe: async (desired) => {
      const scope = readDesired(desired);
      if (!scope) {
        return {
          frontend: unknown("desired-invalid"),
          database: unknown("desired-invalid"),
          image: unknown("desired-invalid"),
          builds: unknown("desired-invalid"),
          services: {},
          queues: {},
        };
      }
      const notInventoried = unknown("not-inventoried");
      const gcp = {
        image: notInventoried,
        builds: notInventoried,
        queues: Object.fromEntries(
          Object.keys(scope.canonical.resources.queues).map((topic) => [topic, notInventoried])
        ),
        services: Object.fromEntries(
          scope.serviceRoles.map((role) => [role, notInventoried])
        ),
      };
      const selected = approvalFor(snapshot, scope);
      if (!selected.approval) {
        return {
          frontend: unknown(selected.reason),
          database: unknown(selected.reason),
          ...gcp,
        };
      }
      const { approval } = selected;
      const [frontend, database] = await Promise.all([
        observeFrontend(approval, picked, request),
        observeDatabase(approval, picked, request, scope.neonBranchName),
      ]);
      if (
        frontend.state !== "present" ||
        database.state !== "present" ||
        !isString(sandboxAccessToken) ||
        !sandboxAccessToken.trim()
      ) {
        return { frontend, database, ...gcp };
      }
      const sandbox = {
        desired: scope.canonical,
        accessToken: sandboxAccessToken,
        request,
      };
      // Bracket sandbox reads so a claim acquired and released during an
      // image lookup cannot leave us planning from a stale missing tag.
      const source = { ...sandbox, workflowId: buildWorkflowId };
      const before = buildWorkflowId === undefined ? undefined : await readBuildRecord(source);
      const [services, image, queues] = await Promise.all([
        observePreviewServices(sandbox),
        observePreviewImage(sandbox),
        observePreviewQueues(sandbox),
      ]);
      const builds = await buildEvidence(before, source, picked.GH_TOKEN);
      return { frontend, database, services, image, queues, builds };
    },
  };
};
