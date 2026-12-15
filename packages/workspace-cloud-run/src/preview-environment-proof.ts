import * as Redacted from "effect/Redacted";
import { previewServiceAccounts } from "./preview-environment.mjs";
import {
  type PreviewRole,
  previewDatabaseEndpoint,
} from "./preview-generation";
import {
  type PreviewProofTarget,
  previewProofIdentity,
} from "./preview-proof-target";

export interface PreviewEnvironmentProofInput {
  readonly expected: PreviewProofTarget;
  readonly role: PreviewRole;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly databaseUrl: Redacted.Redacted<string>;
}

export interface PreviewEnvironmentProof {
  readonly commitSha: string;
  readonly cloudRunRevision: string;
  readonly generation: string;
  readonly workerTag: string;
}

/**
 * The proof one role of a PR's preview environment gives when its container
 * environment is exactly the one the per-PR stack declares for the expected
 * target. Offline: reads only its arguments. Returns undefined for any
 * malformed input or mismatch and never throws.
 */
export const verifyPreviewEnvironmentProof = (
  input: PreviewEnvironmentProofInput
): PreviewEnvironmentProof | undefined => {
  try {
    const { expected, role, env, databaseUrl } = input;
    if (
      !Object.hasOwn(previewServiceAccounts, role) ||
      !Redacted.isRedacted(databaseUrl)
    ) {
      return undefined;
    }
    const identity = previewProofIdentity(expected);
    if (!identity) {
      return undefined;
    }
    const { desired, generation, workerOrigin } = identity;
    const service = desired.resources.services[role];
    const workerTag = desired.version.revision_tag;
    const cloudRunRevision = `${service}-${workerTag}`;
    const declared: Readonly<Record<string, string>> = {
      K_SERVICE: service,
      K_REVISION: cloudRunRevision,
      WORKSPACE_SERVICE_ROLE: role,
      WORKSPACE_DEPLOYMENT_STAGE: "preview",
      WORKSPACE_PREVIEW_COMMIT_SHA: expected.commitSha,
      WORKSPACE_PREVIEW_DEPLOYMENT_ID: expected.deploymentId,
      WORKSPACE_PREVIEW_BRANCH_TAG: desired.branch.backend_branch_tag,
      WORKSPACE_PREVIEW_NEON_BRANCH_ID: expected.neonBranchId,
      WORKSPACE_PREVIEW_DATABASE_ENDPOINT: expected.databaseEndpoint,
      WORKSPACE_PREVIEW_WORKER_ORIGIN: workerOrigin,
    };
    for (const [name, value] of Object.entries(declared)) {
      if (!Object.hasOwn(env, name) || env[name] !== value) {
        return undefined;
      }
    }
    if (
      previewDatabaseEndpoint(Redacted.value(databaseUrl)) !==
      expected.databaseEndpoint
    ) {
      return undefined;
    }
    return {
      commitSha: desired.version.head_sha,
      cloudRunRevision,
      generation,
      workerTag,
    };
  } catch {
    return undefined;
  }
};
