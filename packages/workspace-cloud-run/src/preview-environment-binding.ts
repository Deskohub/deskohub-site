import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type { PreviewCacheDeployment } from "./preview-cache-callback";
import { PreviewPublicOrigin } from "./preview-generation";
import {
  type PreviewProofTarget,
  previewProofIdentity,
} from "./preview-proof-target";

/**
 * A PR's approved preview target together with its approved Vercel
 * deployment, as a trusted controller records it for delivery to another
 * process. The record carries no authenticity: only accept bytes delivered
 * through a channel the receiver already trusts.
 */
export interface PreviewEnvironmentBinding {
  readonly expected: PreviewProofTarget;
  readonly deployment: PreviewCacheDeployment;
}

const schemaVersion = "workspace-preview-environment-binding/v1";
const maxBytes = 4096;

// Field types only. previewProofIdentity owns every target value rule.
const BindingTarget = Schema.Struct({
  prNumber: Schema.Number,
  headRef: Schema.String,
  commitSha: Schema.String,
  deploymentId: Schema.String,
  neonBranchId: Schema.String,
  databaseEndpoint: Schema.String,
});
const BindingDeployment = Schema.Struct({
  id: Schema.String,
  origin: PreviewPublicOrigin,
});
const strict = { onExcessProperty: "error" } as const;
const decodeBinding = Schema.decodeUnknownOption(
  Schema.Struct({ expected: BindingTarget, deployment: BindingDeployment }),
  strict
);
const decodeRecord = Schema.decodeUnknownOption(
  Schema.Struct({
    schema: Schema.Literal(schemaVersion),
    expected: Schema.Unknown,
    deployment: Schema.Unknown,
  }),
  strict
);

/**
 * A fresh plain copy of an object's own fields when the object is plain and
 * every own property is an enumerable string-keyed data field. Reads each
 * descriptor once and never runs a getter. Leaves field values as they are.
 */
const ownDataFields = <Value extends object>(value: Value) => {
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Object.getOwnPropertySymbols(descriptors).length > 0) return undefined;
  const fields = Object.entries(descriptors);
  return fields.every(
    ([, descriptor]) =>
      descriptor.enumerable && Object.hasOwn(descriptor, "value")
  )
    ? Object.fromEntries(
        fields.map(([key, descriptor]) => [key, descriptor.value])
      )
    : undefined;
};

/** A frozen copy of a valid binding read from plain data, or undefined. */
const snapshotBinding = <Value extends object>(value: Value) => {
  const binding = ownDataFields(value);
  if (!binding) return undefined;
  const decoded = decodeBinding({
    ...binding,
    expected: binding.expected && ownDataFields(binding.expected),
    deployment: binding.deployment && ownDataFields(binding.deployment),
  });
  if (Option.isNone(decoded)) return undefined;
  const { prNumber, headRef, commitSha, deploymentId } = decoded.value.expected;
  const { neonBranchId, databaseEndpoint } = decoded.value.expected;
  const { id, origin } = decoded.value.deployment;
  const expected = Object.freeze({
    prNumber,
    headRef,
    commitSha,
    deploymentId,
    neonBranchId,
    databaseEndpoint,
  });
  return previewProofIdentity(expected) &&
    id === deploymentId &&
    URL.parse(origin)?.origin === origin
    ? Object.freeze({ expected, deployment: Object.freeze({ id, origin }) })
    : undefined;
};

const canonicalText = ({ expected, deployment }: PreviewEnvironmentBinding) =>
  JSON.stringify({
    schema: schemaVersion,
    expected: {
      prNumber: expected.prNumber,
      headRef: expected.headRef,
      commitSha: expected.commitSha,
      deploymentId: expected.deploymentId,
      neonBranchId: expected.neonBranchId,
      databaseEndpoint: expected.databaseEndpoint,
    },
    deployment: { id: deployment.id, origin: deployment.origin },
  });

/**
 * The canonical UTF-8 record of a preview binding, from plain data in any
 * key order. Offline and portable: reads only its argument, once. Returns
 * undefined for any invalid, inconsistent or non-plain input and never
 * throws.
 */
export const encodePreviewEnvironmentBinding = (
  input: PreviewEnvironmentBinding
): Uint8Array | undefined => {
  try {
    const binding = snapshotBinding(input);
    if (!binding) return undefined;
    const bytes = new TextEncoder().encode(canonicalText(binding));
    return bytes.length <= maxBytes ? bytes : undefined;
  } catch {
    return undefined;
  }
};

const typedArrayByteLength = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  "byteLength"
)?.get;

/** An own copy of a bounded Uint8Array, read through the intrinsic accessors. */
const copyBoundedBytes = (bytes: Uint8Array) => {
  const length = typedArrayByteLength?.call(bytes);
  return bytes instanceof Uint8Array && length >= 1 && length <= maxBytes
    ? Uint8Array.prototype.slice.call(bytes)
    : undefined;
};

/**
 * The deeply frozen binding in a canonical record. Accepts only the exact
 * bytes encodePreviewEnvironmentBinding produces for a valid binding. It
 * proves nothing about who wrote them. Returns undefined otherwise and never
 * throws.
 */
export const decodePreviewEnvironmentBinding = (
  bytes: Uint8Array
): PreviewEnvironmentBinding | undefined => {
  try {
    const copy = copyBoundedBytes(bytes);
    if (!copy) return undefined;
    // Keep a byte order mark in the text, so the exact comparison rejects it.
    const text = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(copy);
    const record = decodeRecord(JSON.parse(text));
    if (Option.isNone(record)) return undefined;
    const { expected, deployment } = record.value;
    const binding = snapshotBinding({ expected, deployment });
    return binding && canonicalText(binding) === text ? binding : undefined;
  } catch {
    return undefined;
  }
};

/** A trusted configuration handoff, separate from the host's own settings. */
export interface PreviewStartupInput {
  readonly binding: Uint8Array;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly databaseUrl: Redacted.Redacted<string>;
}

/** Take one copy of the record and local observations. The caller must
 * still verify the host and database for its role before serving anything.
 */
export const snapshotPreviewStartup = (input: PreviewStartupInput) => {
  try {
    if (
      !Object.hasOwn(input, "binding") ||
      !Object.hasOwn(input, "env") ||
      !Object.hasOwn(input, "databaseUrl")
    )
      return undefined;
    const binding = decodePreviewEnvironmentBinding(input.binding);
    if (!binding) return undefined;
    const { env, databaseUrl } = input;
    if (!Redacted.isRedacted(databaseUrl)) return undefined;
    return Object.freeze({
      ...binding,
      env: Object.freeze({ ...env }),
      databaseUrl,
    });
  } catch {
    return undefined;
  }
};
