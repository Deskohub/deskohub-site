// Reads the workspace preview binding a trusted controller stored for one
// Vercel deployment of one PR, as version 1 of that deployment's runtime
// secret in the sandbox project.
//
// The reader sends exactly one bounded GET through the caller's transport and
// accepts only the exact `:access` reply for that version: the numbered name,
// canonical base64 data with its matching CRC-32C, and a binding for the same
// PR and deployment. It never reads the environment, never uses the global
// fetch, never logs, never retries and never throws.
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { crc32c } from "./crc32c.mjs";
import { ownDataFields } from "./data-fields";
import {
  previewEnvironmentId,
  previewEnvironmentSecretId,
  previewSandboxProjectNumber,
} from "./preview-environment.mjs";
import {
  decodePreviewEnvironmentBinding,
  maxPreviewBindingBytes,
} from "./preview-environment-binding";
import { PreviewDeploymentId } from "./preview-generation";
import { deskohubRepositoryId, PreviewPrNumber } from "./preview-proof-target";
import {
  accessTokenPattern,
  readBoundedBody,
  untilAborted,
} from "./preview-provider.mjs";
import { sha256Hex } from "./sha256.mjs";

/** Sends one request. It must not follow redirects or cache the reply. */
export type PreviewDeploymentRecordRequest = (
  url: string,
  init: RequestInit
) => Promise<Response>;

export interface PreviewDeploymentRecordInput {
  readonly prNumber: number;
  readonly deploymentId: string;
  readonly accessToken: Redacted.Redacted<string>;
  readonly request: PreviewDeploymentRecordRequest;
}

const maxReplyBytes = 16 * 1024;
const timeoutMs = 15_000;
const secretManagerApi = "https://secretmanager.googleapis.com/v1";
const canonicalBase64 =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const strict = { onExcessProperty: "error" } as const;

const isPrNumber = Schema.is(PreviewPrNumber);
const isDeploymentId = Schema.is(PreviewDeploymentId);

/**
 * The numbered Secret Manager name of version 1 of the runtime secret for one
 * deployment of one PR, or undefined for anything but a PR number in range and
 * a canonical deployment ID. Never throws.
 */
export const previewDeploymentRecordName = (
  prNumber: number,
  deploymentId: string
): string | undefined => {
  try {
    if (!isPrNumber(prNumber) || !isDeploymentId(deploymentId)) {
      return undefined;
    }
    const environmentId = previewEnvironmentId({
      repositoryId: deskohubRepositoryId,
      prNumber,
    });
    const secretId = previewEnvironmentSecretId(
      environmentId,
      `runtime-${sha256Hex(deploymentId)}`
    );
    return `projects/${previewSandboxProjectNumber}/secrets/${secretId}/versions/1`;
  } catch {
    return undefined;
  }
};

const decodeInput = Schema.decodeUnknownOption(
  Schema.Struct({
    prNumber: PreviewPrNumber,
    deploymentId: PreviewDeploymentId,
    accessToken: Schema.declare(
      (u): u is PreviewDeploymentRecordInput["accessToken"] =>
        Redacted.isRedacted(u)
    ),
    request: Schema.declare(
      (u): u is PreviewDeploymentRecordRequest => u instanceof Function
    ),
  }),
  strict
);
const isAccessToken = Schema.is(
  Schema.String.check(Schema.isPattern(accessTokenPattern))
);

const snapshotInput = (input: PreviewDeploymentRecordInput) => {
  const fields = ownDataFields(input);
  const decoded = fields && Option.getOrUndefined(decodeInput(fields));
  if (!decoded) return undefined;
  const { prNumber, deploymentId, accessToken, request } = decoded;
  const token = Redacted.value(accessToken);
  const name = previewDeploymentRecordName(prNumber, deploymentId);
  if (!isAccessToken(token) || !name) return undefined;
  return {
    prNumber,
    deploymentId,
    name,
    url: `${secretManagerApi}/${name}:access`,
    token,
    request,
  };
};
type RecordTarget = NonNullable<ReturnType<typeof snapshotInput>>;

// A genuine Response whose fields all come from the intrinsic accessors.
const isIntrinsicResponse = (response: Response) =>
  response instanceof Response &&
  Object.getPrototypeOf(response) === Response.prototype &&
  Reflect.ownKeys(response).length === 0;

// Exactly the `:access` reply of one secret version, in JSON.
const decodeReply = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.String,
      payload: Schema.Struct({
        data: Schema.String.check(Schema.isPattern(canonicalBase64)),
        dataCrc32c: Schema.String,
      }),
    })
  ),
  strict
);

// The bytes of canonical base64, or undefined for a non-canonical encoding.
const decodeBase64 = (data: string) => {
  const binary = atob(data);
  return btoa(binary) === data
    ? Uint8Array.from(binary, (char) => char.charCodeAt(0))
    : undefined;
};

// The stored bytes when the reply is exactly the `:access` reply for `name`.
const payloadBytes = (text: string, name: string) => {
  const reply = Option.getOrUndefined(decodeReply(text));
  if (!reply || reply.name !== name) return undefined;
  const bytes = decodeBase64(reply.payload.data);
  return bytes &&
    bytes.byteLength >= 1 &&
    bytes.byteLength <= maxPreviewBindingBytes &&
    reply.payload.dataCrc32c === String(crc32c(bytes))
    ? bytes
    : undefined;
};

const replyDecoder = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

const read = async (target: RecordTarget, signal: AbortSignal) => {
  const { request } = target;
  const response = await request(target.url, {
    method: "GET",
    redirect: "error",
    cache: "no-store",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${target.token}`,
    },
    signal,
  });
  if (!isIntrinsicResponse(response)) return undefined;
  if (
    response.type === "error" ||
    response.redirected ||
    response.status !== 200 ||
    (response.url !== "" && response.url !== target.url)
  ) {
    void response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  const body = await readBoundedBody(response, maxReplyBytes, signal);
  const bytes = payloadBytes(replyDecoder.decode(body), target.name);
  const binding = bytes && decodePreviewEnvironmentBinding(bytes);
  return binding &&
    binding.expected.prNumber === target.prNumber &&
    binding.expected.deploymentId === target.deploymentId
    ? new Uint8Array(bytes)
    : undefined;
};

/**
 * The verified binding record stored for one deployment of one PR, as fresh
 * bytes, or undefined. Takes exact plain input with a redacted bearer token
 * and an injected transport, and snapshots it before the first await. Sends
 * one GET bounded to 15 seconds and never rejects.
 */
export const readPreviewDeploymentRecord = async (
  input: PreviewDeploymentRecordInput
): Promise<Uint8Array | undefined> => {
  try {
    const target = snapshotInput(input);
    if (!target) return undefined;
    const signal = AbortSignal.timeout(timeoutMs);
    return await untilAborted(read(target, signal), signal);
  } catch {
    return undefined;
  }
};
