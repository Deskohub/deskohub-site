import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import {
  previewCallbackOriginFingerprint,
  previewCallbackOriginFingerprintVariable,
  pilotCallbackOriginVariable as rawFrontendOriginVariable,
} from "./preview-environment.mjs";
import { verifyPreviewRuntime } from "./preview-environment-proof";
import { verifyPreviewFrontendRuntime } from "./preview-frontend-runtime";
import { PreviewPublicOrigin } from "./preview-generation";
import {
  type PreviewProofTarget,
  snapshotProofTarget,
} from "./preview-proof-target";

/** The frontend route that receives cache invalidations. */
export const cacheInvalidationPath = "/api/internal/cache-invalidations";

/**
 * The approved Vercel deployment of a PR's preview: its immutable deployment
 * ID and origin, verified independently by the trusted controller. Never take
 * either from an event, a request header or user configuration.
 */
export interface PreviewCacheDeployment {
  readonly id: string;
  readonly origin: string;
}

export interface PreviewCacheCallbackInput {
  readonly expected: PreviewProofTarget;
  readonly deployment: PreviewCacheDeployment;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly databaseUrl: Redacted.Redacted<string>;
}

/** Where a PR's tasks worker sends cache invalidations, and for which audience. */
export interface PreviewCacheCallbackTarget {
  readonly url: string;
  readonly audience: string;
  readonly generation: string;
}

/** Whom a PR's Vercel deployment accepts cache invalidations from. */
export interface PreviewCacheInvalidator {
  readonly email: string;
  readonly audience: string;
  readonly generation: string;
}

const isString = Schema.is(Schema.String);
const isPublicOrigin = Schema.is(PreviewPublicOrigin);

/** Own copies of every input value, read once, so later getters are moot. */
const snapshotInput = (input: PreviewCacheCallbackInput) => {
  const { expected, deployment, env, databaseUrl } = input;
  const { id, origin } = deployment;
  const target = snapshotProofTarget(expected);
  if (
    !isString(id) ||
    id !== target.deploymentId ||
    !isPublicOrigin(origin) ||
    URL.parse(origin)?.origin !== origin
  ) {
    return undefined;
  }
  return { expected: target, origin, env: { ...env }, databaseUrl };
};

/**
 * The cache callback of a PR's tasks worker when its container is exactly the
 * tagged worker the expected target declares. Offline: reads only its
 * arguments. Returns undefined for any malformed input or mismatch and never
 * throws.
 */
export const previewCacheCallbackTarget = (
  input: PreviewCacheCallbackInput
): PreviewCacheCallbackTarget | undefined => {
  try {
    const snapshot = snapshotInput(input);
    if (!snapshot) return undefined;
    const { expected, origin, env, databaseUrl } = snapshot;
    // A worker has no Vercel system URL of its own. Check the fingerprint
    // pinned on this revision before using the controller's destination, and
    // refuse a raw origin that could stand in for that destination.
    if (
      Object.hasOwn(env, rawFrontendOriginVariable) ||
      !Object.hasOwn(env, previewCallbackOriginFingerprintVariable) ||
      env[previewCallbackOriginFingerprintVariable] !==
        previewCallbackOriginFingerprint(origin)
    )
      return undefined;
    const verified = verifyPreviewRuntime({
      role: "tasks-worker",
      expected,
      env,
      databaseUrl,
    });
    if (!verified) return undefined;
    return Object.freeze({
      url: `${origin}${cacheInvalidationPath}`,
      audience: origin,
      generation: verified.proof.generation,
    });
  } catch {
    return undefined;
  }
};

/**
 * The tasks worker a PR's Vercel deployment accepts cache invalidations from,
 * when that deployment is exactly the approved one. Offline: reads only its
 * arguments. Returns undefined for any malformed input or mismatch and never
 * throws.
 */
export const previewCacheInvalidator = (
  input: PreviewCacheCallbackInput
): PreviewCacheInvalidator | undefined => {
  try {
    const snapshot = snapshotInput(input);
    if (!snapshot) return undefined;
    const { expected, origin, env, databaseUrl } = snapshot;
    const identity = verifyPreviewFrontendRuntime({
      expected,
      deploymentOrigin: origin,
      env,
      databaseUrl,
    });
    if (!identity) return undefined;
    return Object.freeze({
      email: identity.desired.resources.service_accounts.worker,
      audience: origin,
      generation: identity.generation,
    });
  } catch {
    return undefined;
  }
};
