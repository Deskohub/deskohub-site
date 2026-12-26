import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import {
  previewDatabaseEndpoint,
  previewFrontendOrigin,
} from "./preview-generation";
import {
  deskohubRepositoryId,
  type PreviewProofTarget,
  previewProofIdentity,
  snapshotProofTarget,
} from "./preview-proof-target";

export interface PreviewFrontendRuntimeInput {
  readonly expected: PreviewProofTarget;
  readonly deploymentOrigin: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly databaseUrl: Redacted.Redacted<string>;
}

/**
 * The PR's preview identity when this Vercel deployment is exactly the
 * approved one: its own Vercel settings, its immutable origin and its database
 * endpoint all match the expected target. The origin must come from verified
 * provider discovery. The local Vercel values can disqualify a target, never
 * select a destination. Offline. Returns undefined for any mismatch and never
 * throws.
 */
export const verifyPreviewFrontendRuntime = (
  input: PreviewFrontendRuntimeInput
) => {
  try {
    const { deploymentOrigin, databaseUrl } = input;
    const expected = snapshotProofTarget(input.expected);
    // Read every setting once, so a getter cannot pass one check and drift.
    const env = { ...input.env };
    const identity = previewProofIdentity(expected);
    if (!identity || !Redacted.isRedacted(databaseUrl)) return undefined;
    const bindings = {
      VERCEL_ENV: "preview",
      VERCEL_GIT_PROVIDER: "github",
      VERCEL_GIT_REPO_ID: String(deskohubRepositoryId),
      VERCEL_GIT_COMMIT_REF: expected.headRef,
      VERCEL_GIT_COMMIT_SHA: expected.commitSha,
      VERCEL_DEPLOYMENT_ID: expected.deploymentId,
    };
    for (const [key, value] of Object.entries(bindings)) {
      if (!Object.hasOwn(env, key) || env[key] !== value) return undefined;
    }
    const host = env.VERCEL_URL;
    if (
      !Object.hasOwn(env, "VERCEL_URL") ||
      !Schema.is(Schema.String)(host) ||
      !Schema.is(Schema.String)(deploymentOrigin) ||
      !deploymentOrigin ||
      previewFrontendOrigin(host) !== deploymentOrigin ||
      previewDatabaseEndpoint(Redacted.value(databaseUrl)) !==
        expected.databaseEndpoint
    ) {
      return undefined;
    }
    return identity;
  } catch {
    return undefined;
  }
};
