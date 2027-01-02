import { types } from "node:util";
import {
  hasExactKeys,
  ownDataFields,
} from "@deskohub/workspace-cloud-run/data-fields";
import { maxPreviewBindingBytes } from "@deskohub/workspace-cloud-run/preview-environment-binding";
import {
  type PostHogFeatureFlagKey,
  postHogFeatureFlags,
} from "@deskohub/workspace-domain/features/feature-flags/generated/contract";

/**
 * Trusted per-installation feature flag profile for one installed preview
 * deployment, bound to its exact canonical UTF-8 JSON binding text with a
 * non-empty own map of generated contract keys to booleans.
 */
export interface PreviewFeatureFlagsInput {
  readonly binding: string;
  readonly overrides: Readonly<Partial<Record<PostHogFeatureFlagKey, boolean>>>;
}

const profileKeys = ["binding", "overrides"] as const;
const contractFlagKeys = new Set<string>(postHogFeatureFlags.keys);
const utf8Decoder = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

/**
 * Own enumerable plain data fields, rejecting arrays and Proxies without
 * running traps or getters.
 */
export const plainDataFields = (value: unknown) =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  !types.isProxy(value)
    ? ownDataFields(value)
    : undefined;

/**
 * Synchronously validates a trusted preview feature flag profile against the
 * freshly encoded canonical binding bytes of this deployment and returns its
 * serialized override map, or `undefined` on any mismatch or malformed input.
 */
export const serializePreviewFeatureFlags = (
  input: unknown,
  expectedBinding: Uint8Array
): string | undefined => {
  try {
    const fields = plainDataFields(input);
    if (!fields || !hasExactKeys(fields, profileKeys)) return undefined;
    const expectedText = utf8Decoder.decode(expectedBinding);
    const { binding, overrides } = fields;
    if (
      typeof binding !== "string" ||
      binding.length === 0 ||
      binding.length > maxPreviewBindingBytes ||
      !binding.isWellFormed() ||
      binding !== expectedText
    )
      return undefined;
    const overrideFields = plainDataFields(overrides);
    if (!overrideFields) return undefined;
    const entries = Object.entries(overrideFields);
    if (
      entries.length === 0 ||
      !entries.every(
        ([key, value]) =>
          contractFlagKeys.has(key) && typeof value === "boolean"
      )
    )
      return undefined;
    return JSON.stringify(overrideFields);
  } catch {
    return undefined;
  }
};
