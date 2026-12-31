import {
  postHogFeatureFlagOverrideEnvironmentSchema,
  resolveFeatureFlagOverrides,
} from "@deskohub/workspace-backend/features/feature-flags/backend/feature-flag-overrides";
import {
  decodePreviewEnvironmentBinding,
  encodePreviewEnvironmentBinding,
} from "@deskohub/workspace-cloud-run/preview-environment-binding";
import {
  type PostHogFeatureFlagKey,
  postHogFeatureFlags,
} from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { Schema } from "effect";
import {
  type PreviewFeatureFlagsInput,
  plainDataFields,
  serializePreviewFeatureFlags,
} from "./preview-feature-flags";

/** Complete boolean flag selection for one preview PR over the contract. */
type CompletePreviewFeatureFlagSelection = Readonly<
  Record<PostHogFeatureFlagKey, boolean>
>;

/**
 * One immutable PR release selection created before simulated website build
 * and later bound to each fresh canonical deployment record for the PR's API
 * and tasks worker.
 */
interface PreviewReleaseSettings {
  readonly overrides: CompletePreviewFeatureFlagSelection;
  readonly websiteEnv: Readonly<{
    readonly VERCEL_ENV: "preview";
    readonly POSTHOG_FEATURE_FLAG_OVERRIDES: string;
  }>;
  readonly bindToRecord: (record: Uint8Array) => PreviewFeatureFlagsInput;
}

/** An installation gets a fresh selection or a previously bound profile to check. */
type PreviewReleaseInput =
  | { readonly release: PreviewReleaseSettings; readonly featureFlags?: never }
  | {
      readonly featureFlags?: PreviewFeatureFlagsInput;
      readonly release?: never;
    };

const contractFlagKeys = new Set<string>(postHogFeatureFlags.keys);
const completeSelectionSchema = Schema.Record(
  Schema.Literals(postHogFeatureFlags.keys),
  Schema.Boolean
);
const decodeCompleteSelection = Schema.decodeUnknownSync(
  completeSelectionSchema
);
const decodeOverrideEnvironment = Schema.decodeUnknownSync(
  postHogFeatureFlagOverrideEnvironmentSchema
);
const utf8Decoder = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

/**
 * Builds one immutable complete boolean feature-flag selection for a preview
 * PR. Any contract key omitted from `overrides` defaults to `false` (closed)
 * in this synthetic fixture.
 */
export const createPreviewReleaseSettings = (
  overrides: Readonly<Partial<Record<PostHogFeatureFlagKey, boolean>>> = {}
): PreviewReleaseSettings => {
  const fields = plainDataFields(overrides);
  if (!fields) {
    throw new TypeError("Preview release overrides must be a plain object");
  }
  for (const [key, value] of Object.entries(fields)) {
    if (!contractFlagKeys.has(key) || typeof value !== "boolean") {
      throw new TypeError(
        "Preview release overrides must map contract keys to booleans"
      );
    }
  }

  const completeMap: Partial<Record<PostHogFeatureFlagKey, boolean>> = {};
  for (const key of postHogFeatureFlags.keys) {
    const value = fields[key];
    completeMap[key] = typeof value === "boolean" ? value : false;
  }
  const overridesJson = JSON.stringify(completeMap);
  const validated = decodeOverrideEnvironment({
    VERCEL_ENV: "preview",
    POSTHOG_FEATURE_FLAG_OVERRIDES: overridesJson,
  });
  const resolved = resolveFeatureFlagOverrides(
    validated.POSTHOG_FEATURE_FLAG_OVERRIDES
  );
  const complete = Object.freeze(decodeCompleteSelection(resolved));
  if (
    !postHogFeatureFlags.keys.every((key) => complete[key] === completeMap[key])
  ) {
    throw new Error("Preview release overrides failed contract validation");
  }

  const websiteEnv = Object.freeze({
    VERCEL_ENV: "preview" as const,
    POSTHOG_FEATURE_FLAG_OVERRIDES: overridesJson,
  });

  const bindToRecord = (record: Uint8Array): PreviewFeatureFlagsInput => {
    const decoded = decodePreviewEnvironmentBinding(record);
    const canonical = decoded
      ? encodePreviewEnvironmentBinding(decoded)
      : undefined;
    if (!canonical) {
      throw new Error("Preview binding record must be canonical");
    }
    const profile: PreviewFeatureFlagsInput = Object.freeze({
      binding: utf8Decoder.decode(canonical),
      overrides: complete,
    });
    if (serializePreviewFeatureFlags(profile, canonical) !== overridesJson) {
      throw new Error("Preview feature flag profile failed binding validation");
    }
    return profile;
  };

  return Object.freeze({
    overrides: complete,
    websiteEnv,
    bindToRecord,
  });
};

/**
 * Resolves an optional PR release selection against `record`, or passes a
 * pre-bound profile through unchanged so `previewServiceHost` enforces
 * freshness and binding checks.
 */
export const resolvePreviewFeatureFlags = (
  settings: PreviewReleaseInput,
  record: Uint8Array
): PreviewFeatureFlagsInput | undefined =>
  settings.release
    ? settings.release.bindToRecord(record)
    : settings.featureFlags;
