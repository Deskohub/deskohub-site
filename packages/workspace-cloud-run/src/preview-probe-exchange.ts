import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  bodyOf,
  cancelQuietly,
  readBoundedText,
  whenAborted,
} from "./bounded-response";
import type { PreviewEnvironmentProof } from "./preview-environment-proof";
import { verifyPreviewProbeResponse } from "./preview-probe-response";
import { previewProbeTarget } from "./preview-probe-target";
import type { PreviewProofTarget } from "./preview-proof-target";

export interface PreviewProbeRequest {
  readonly invoker: string;
  readonly audience: string;
  readonly url: string;
  readonly init: RequestInit;
}

/**
 * Sends one probe request. The caller authenticates it as `invoker` for
 * `audience`; the exchange itself never sees a credential.
 */
export type PreviewProbeTransport = (
  request: PreviewProbeRequest
) => Promise<Response>;

export const previewProbeTimeoutMs = 15_000;
export const previewProbeBodyLimitBytes = 8 * 1024;

const jsonContentType =
  /^application\/json(?:[ \t]*;[ \t]*charset=(?:utf-8|"utf-8"))?$/i;
const decodeJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Unknown)
);

/** Own copies of the trusted fields, read once, so later mutation is moot. */
const snapshotTarget = (expected: PreviewProofTarget): PreviewProofTarget => {
  const { prNumber, headRef, commitSha, deploymentId } = expected;
  const { neonBranchId, databaseEndpoint } = expected;
  return {
    prNumber,
    headRef,
    commitSha,
    deploymentId,
    neonBranchId,
    databaseEndpoint,
  };
};

const refusedTypes = new Set(["error", "opaque", "opaqueredirect"]);

const acceptedBody = async (
  response: Response,
  url: string,
  signal: AbortSignal
) => {
  if (
    Object.getPrototypeOf(response) !== Response.prototype ||
    Reflect.ownKeys(response).length > 0
  ) {
    cancelQuietly(bodyOf(response));
    return undefined;
  }
  const { body, headers, status } = response;
  const accepted =
    status === 200 &&
    !response.redirected &&
    !refusedTypes.has(response.type) &&
    (response.url === "" || response.url === url) &&
    !response.bodyUsed &&
    body !== null &&
    jsonContentType.test(headers.get("content-type") ?? "");
  const declared = headers.get("content-length");
  if (
    !accepted ||
    (declared !== null &&
      (!/^\d+$/.test(declared) ||
        Number(declared) > previewProbeBodyLimitBytes))
  ) {
    cancelQuietly(body);
    return undefined;
  }
  const text = await readBoundedText(body, previewProbeBodyLimitBytes, signal);
  if (text === undefined) return undefined;
  return Option.match(decodeJson(text), {
    onNone: () => undefined,
    onSome: (parsed) => ({ status, headers, body: parsed }),
  });
};

/**
 * Asks a PR's tagged preview API revision for its backend preview proof and
 * returns the proof only when the reply is exactly the declared one for the
 * expected target. One GET through the given transport, bounded in time and
 * size, with no retries. Returns undefined for any refusal and never throws.
 */
export const exchangePreviewProbe = async (
  input: Parameters<typeof previewProbeTarget>[0],
  transport: PreviewProbeTransport
): Promise<PreviewEnvironmentProof | undefined> => {
  let expected: PreviewProofTarget;
  let target: ReturnType<typeof previewProbeTarget>;
  try {
    const { deploymentOrigin, env, databaseUrl } = input;
    expected = snapshotTarget(input.expected);
    target = previewProbeTarget({
      expected,
      deploymentOrigin,
      env,
      databaseUrl,
    });
  } catch {
    return undefined;
  }
  if (!target) return undefined;
  const { invoker, audience, url, requestHeaders } = target;

  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(), previewProbeTimeoutMs);
  try {
    const exchange = (async () => {
      const response = await transport({
        invoker,
        audience,
        url,
        init: {
          method: "GET",
          headers: { ...requestHeaders, accept: "application/json" },
          credentials: "omit",
          cache: "no-store",
          redirect: "error",
          signal,
        },
      });
      if (!(response instanceof Response)) return undefined;
      if (signal.aborted) {
        cancelQuietly(bodyOf(response));
        return undefined;
      }
      return acceptedBody(response, url, signal);
    })();
    const reply = await Promise.race([
      exchange.catch(() => undefined),
      whenAborted(signal),
    ]);
    if (!reply || signal.aborted) return undefined;
    return verifyPreviewProbeResponse(expected, reply);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
};
