import { desiredPreviewEnvironment } from "@deskohub/workspace-cloud-run/preview-environment";
import { previewDatabaseEndpoint } from "@deskohub/workspace-cloud-run/preview-generation";
import {
  deskohubRepositoryId,
  type PreviewProofTarget,
  previewProofIdentity,
} from "@deskohub/workspace-cloud-run/preview-proof-target";
import { Redacted } from "effect";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import type { PreviewCacheReceiverDependencies } from "./preview-cache-receiver";

// Synthetic Neon URL and Vercel hosts: no real endpoint or credential.
export const syntheticDatabaseUrl =
  "postgresql://synthetic:synthetic@ep-synthetic-receiver-000001.eu-central-1.aws.neon.tech/neondb?sslmode=require";
export const otherDatabaseUrl = syntheticDatabaseUrl.replace(
  "-000001.",
  "-000002."
);

const endpointOf = (url: string) => {
  const endpoint = previewDatabaseEndpoint(url);
  if (!endpoint) throw new Error("synthetic URL must parse");
  return endpoint;
};

export const previewTarget = (
  overrides: Partial<PreviewProofTarget> = {}
): PreviewProofTarget => ({
  prNumber: 1878,
  headRef: "feat/1878-preview-cache",
  commitSha: "a".repeat(40),
  deploymentId: "dpl_SyntheticReceiver1878",
  neonBranchId: "br-synthetic-receiver-1878",
  databaseEndpoint: endpointOf(syntheticDatabaseUrl),
  ...overrides,
});

/** The PR's tasks worker account, derived without the verifier. */
export const workerEmailOf = (expected: PreviewProofTarget) =>
  desiredPreviewEnvironment({
    repository_id: deskohubRepositoryId,
    pr_number: expected.prNumber,
    head_ref: expected.headRef,
    head_sha: expected.commitSha,
  }).resources.service_accounts.worker;

export const generationOf = (expected: PreviewProofTarget) => {
  const generation = previewProofIdentity(expected)?.generation;
  if (!generation) throw new Error("synthetic target must resolve");
  return generation;
};

const hostOf = (expected: PreviewProofTarget) =>
  `workspace-${expected.deploymentId.slice(4).toLowerCase()}.vercel.app`;

export const originOf = (expected: PreviewProofTarget) =>
  `https://${hostOf(expected)}`;

/** The Vercel settings the approved deployment runs with. */
export const frontendEnv = (
  expected: PreviewProofTarget
): Record<string, string | undefined> => ({
  VERCEL_ENV: "preview",
  VERCEL_GIT_PROVIDER: "github",
  VERCEL_GIT_REPO_ID: String(deskohubRepositoryId),
  VERCEL_GIT_COMMIT_REF: expected.headRef,
  VERCEL_GIT_COMMIT_SHA: expected.commitSha,
  VERCEL_DEPLOYMENT_ID: expected.deploymentId,
  VERCEL_URL: hostOf(expected),
});

export const receiverInput = (expected = previewTarget()) => ({
  expected,
  deployment: { id: expected.deploymentId, origin: originOf(expected) },
  env: frontendEnv(expected),
  databaseUrl: Redacted.make(syntheticDatabaseUrl),
});

/** A local stand-in for Google's signing keys; nothing leaves the process. */
export const makeGoogleSigner = async () => {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const keys = createLocalJWKSet({ keys: [await exportJWK(publicKey)] });
  const sign = (
    claims: {
      readonly email: string;
      readonly audience: string | string[];
      readonly issuer?: string;
      readonly emailVerified?: boolean;
      readonly expiresAt?: string | number;
    },
    key: CryptoKey = privateKey
  ) =>
    new SignJWT({
      email: claims.email,
      email_verified: claims.emailVerified ?? true,
    })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(claims.issuer ?? "https://accounts.google.com")
      .setAudience(claims.audience)
      .setIssuedAt()
      .setExpirationTime(claims.expiresAt ?? "1h")
      .sign(key);
  return { keys, sign };
};

/** Records each expiry in call order; `fail` makes the named entry throw. */
export const recordingExpiry = (fail?: {
  readonly tag?: string;
  readonly path?: string;
}) => {
  const calls: string[] = [];
  const dependencies: Omit<
    PreviewCacheReceiverDependencies,
    "googleIdentityKeys"
  > = {
    expireTag: (tag) => {
      if (tag === fail?.tag) throw new Error("synthetic tag expiry failure");
      calls.push(`tag:${tag}`);
    },
    expirePath: async (path) => {
      if (path === fail?.path) throw new Error("synthetic path expiry failure");
      calls.push(`path:${path}`);
    },
  };
  return { calls, ...dependencies };
};
