import * as Redacted from "effect/Redacted";
import { previewServiceAccounts } from "./preview-environment.mjs";
import {
  type PreviewRole,
  previewDatabaseEndpoint,
} from "./preview-generation";
import {
  type PreviewProofTarget,
  previewProofIdentity,
  snapshotProofTarget,
} from "./preview-proof-target";

/** What the name of every setting only a preview service carries starts with. */
export const previewSettingPrefix = "WORKSPACE_PREVIEW_";

/** The variables checked against the controller target, apart from the redacted database URL. */
export const previewRuntimeVariables = Object.freeze([
  "K_SERVICE",
  "K_REVISION",
  "WORKSPACE_SERVICE_ROLE",
  "WORKSPACE_DEPLOYMENT_STAGE",
  "WORKSPACE_PREVIEW_COMMIT_SHA",
  "WORKSPACE_PREVIEW_DEPLOYMENT_ID",
  "WORKSPACE_PREVIEW_BRANCH_TAG",
  "WORKSPACE_PREVIEW_NEON_BRANCH_ID",
  "WORKSPACE_PREVIEW_DATABASE_ENDPOINT",
  "WORKSPACE_PREVIEW_WORKER_ORIGIN",
] as const);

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
): PreviewEnvironmentProof | undefined => verifyPreviewRuntime(input)?.proof;

/** Keep routing data local. Only the proof may be returned over HTTP. */
export const verifyPreviewRuntime = (input: PreviewEnvironmentProofInput) => {
  try {
    const { role, env, databaseUrl } = input;
    const expected = snapshotProofTarget(input.expected);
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
    const declared: Readonly<
      Record<(typeof previewRuntimeVariables)[number], string>
    > = {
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
    const proof = {
      commitSha: desired.version.head_sha,
      cloudRunRevision,
      generation,
      workerTag,
    };
    return {
      proof,
      resources: desired.resources,
      workerOrigin,
      declared: Object.freeze(declared),
    };
  } catch {
    return undefined;
  }
};
