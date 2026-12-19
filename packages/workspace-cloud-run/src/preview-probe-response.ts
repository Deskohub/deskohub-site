import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { PreviewEnvironmentProof } from "./preview-environment-proof";
import {
  backendRevisionHeader,
  cloudRunRevisionHeader,
  previewGenerationHeader,
} from "./preview-generation";
import {
  type PreviewProofTarget,
  previewProofIdentity,
} from "./preview-proof-target";

const refusedTypes = new Set(["error", "opaque", "opaqueredirect"]);

// An in-process Response has no URL. A transport that reports a URL must
// have reached the exact deployment and path originally requested.
export const isDirectPreviewResponse = (response: Response, url: string) =>
  response instanceof Response &&
  Object.getPrototypeOf(response) === Response.prototype &&
  Reflect.ownKeys(response).length === 0 &&
  !response.redirected &&
  !refusedTypes.has(response.type) &&
  (!response.url || response.url === url) &&
  !response.bodyUsed;

export const previewCacheHeaders = Object.freeze({
  "cache-control": "private, no-store",
});

export const previewRevisionHeaders = (proof: PreviewEnvironmentProof) => ({
  [backendRevisionHeader]: proof.commitSha,
  [cloudRunRevisionHeader]: proof.cloudRunRevision,
  [previewGenerationHeader]: proof.generation,
});

export const previewProofHeaders = (proof: PreviewEnvironmentProof) => ({
  ...previewCacheHeaders,
  ...previewRevisionHeaders(proof),
});

/** Both routes expose only the four public fields, even if the caller adds metadata. */
export const previewProofBody = (proof: PreviewEnvironmentProof) =>
  Object.freeze({
    commitSha: proof.commitSha,
    generation: proof.generation,
    cloudRunRevision: proof.cloudRunRevision,
    workerTag: proof.workerTag,
  });

export interface PreviewProbeResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly body: unknown;
}

const strict = { onExcessProperty: "error" } as const;

/** A plain object, so every field the proof reads is its own. */
const isPlainObject = Schema.is(
  Schema.ObjectKeyword.check(
    Schema.makeFilter((body) =>
      [Object.prototype, null].includes(Object.getPrototypeOf(body))
    )
  )
);

/** Exactly the declared proof fields, nothing more. */
const exactProof = (proof: PreviewEnvironmentProof) =>
  Schema.decodeUnknownOption(
    Schema.Struct({
      commitSha: Schema.Literal(proof.commitSha),
      generation: Schema.Literal(proof.generation),
      cloudRunRevision: Schema.Literal(proof.cloudRunRevision),
      workerTag: Schema.Literal(proof.workerTag),
    }),
    strict
  );

/**
 * The proof a PR's preview API gives in answer to the backend preview probe,
 * when its status, headers and body are exactly the ones the API revision the
 * per-PR stack declares for the expected target returns. Offline: reads only
 * its arguments. Returns a fresh proof, or undefined for any malformed input
 * or mismatch, and never throws.
 */
export const verifyPreviewProbeResponse = (
  expected: PreviewProofTarget,
  response: PreviewProbeResponse
): PreviewEnvironmentProof | undefined => {
  try {
    const identity = previewProofIdentity(expected);
    if (!identity) return undefined;
    const { desired, generation } = identity;
    const workerTag = desired.version.revision_tag;
    const proof: PreviewEnvironmentProof = {
      commitSha: desired.version.head_sha,
      cloudRunRevision: `${desired.resources.services.api}-${workerTag}`,
      generation,
      workerTag,
    };
    if (response.status !== 200 || !(response.headers instanceof Headers)) {
      return undefined;
    }
    for (const [name, value] of Object.entries(previewRevisionHeaders(proof))) {
      if (response.headers.get(name) !== value) return undefined;
    }
    const { body } = response;
    return isPlainObject(body) &&
      Object.keys(proof).every((field) => Object.hasOwn(body, field)) &&
      Option.isSome(exactProof(proof)(body))
      ? proof
      : undefined;
  } catch {
    return undefined;
  }
};
