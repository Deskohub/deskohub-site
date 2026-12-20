import * as Schema from "effect/Schema";
import {
  desiredPreviewEnvironment,
  deskohubRepositoryId,
} from "./preview-environment.mjs";
import {
  PreviewCommitSha,
  PreviewDeploymentId,
  PreviewNeonBranchId,
  PreviewRuntimeBinding,
  taggedCloudRunOrigin,
} from "./preview-generation";
import { sha256Hex } from "./sha256.mjs";

export { deskohubRepositoryId };

// Keep this check portable to the frontend. The protected approval reader
// also runs git check-ref-format before accepting a provider record.
const reserved = new Set([
  "main",
  "HEAD",
  "e2e/nightly",
  "AUTO_MERGE",
  "BISECT_HEAD",
  "CHERRY_PICK_HEAD",
  "FETCH_HEAD",
  "MERGE_HEAD",
  "ORIG_HEAD",
  "REBASE_HEAD",
  "REVERT_HEAD",
]);
export const PreviewHeadRef = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/),
  Schema.makeFilter(
    (ref) =>
      !reserved.has(ref) &&
      !ref.startsWith("refs/") &&
      !ref.includes("..") &&
      !ref.endsWith(".") &&
      ref
        .split("/")
        .every(
          (part) =>
            part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock")
        )
  )
);

export const PreviewPrNumber = Schema.Number.check(
  Schema.isInt(),
  Schema.isBetween({ minimum: 1, maximum: 999_999_999 })
);

const proofTarget = Schema.Struct({
  prNumber: PreviewPrNumber,
  headRef: PreviewHeadRef,
  commitSha: PreviewCommitSha,
  deploymentId: PreviewDeploymentId,
  neonBranchId: PreviewNeonBranchId,
  databaseEndpoint: PreviewRuntimeBinding.fields.databaseEndpoint,
});
export type PreviewProofTarget = typeof proofTarget.Type;

// Expected values must come from the trusted deployment and its approved
// database pin. A matching generation is a consistency check, never authority.
export const previewProofIdentity = (target: PreviewProofTarget) => {
  if (!Schema.is(proofTarget)(target)) return undefined;
  const desired = desiredPreviewEnvironment({
    repository_id: deskohubRepositoryId,
    pr_number: target.prNumber,
    head_ref: target.headRef,
    head_sha: target.commitSha,
  });
  const workerOrigin = taggedCloudRunOrigin(
    desired.resources.service_origins["tasks-worker"],
    desired.version.revision_tag
  );
  if (!workerOrigin) return undefined;
  // Include the complete PR scope and provider identities. Two PRs can
  // point at the same commit, and a branch can be recreated under its name.
  const generation = sha256Hex(
    JSON.stringify([
      "workspace-preview-proof/v1",
      desired.environment_id,
      target.headRef,
      target.commitSha,
      target.deploymentId,
      target.neonBranchId,
      target.databaseEndpoint,
    ])
  );
  return { desired, generation, workerOrigin };
};

/** Own copies of the trusted fields, read once, so later mutation is moot. */
export const snapshotProofTarget = (
  expected: PreviewProofTarget
): PreviewProofTarget => {
  const { prNumber, headRef, commitSha, deploymentId } = expected;
  const { neonBranchId, databaseEndpoint } = expected;
  return Object.freeze({
    prNumber,
    headRef,
    commitSha,
    deploymentId,
    neonBranchId,
    databaseEndpoint,
  });
};
