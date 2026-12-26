import * as Redacted from "effect/Redacted";
import { crc32c } from "./crc32c.mjs";
import type {
  PreviewDeploymentRecordInput,
  PreviewDeploymentRecordRequest,
} from "./preview-deployment-record";
import {
  encodePreviewEnvironmentBinding,
  type PreviewEnvironmentBinding,
} from "./preview-environment-binding";

export const syntheticToken = "ya29.synthetic-token_value~1";
export const prNumber = 1878;
export const deploymentId = "dpl_synthetic";

export const bindingFor = (
  pr: number,
  id: string
): PreviewEnvironmentBinding => ({
  expected: {
    prNumber: pr,
    headRef: "feat/preview",
    commitSha: "a".repeat(40),
    deploymentId: id,
    neonBranchId: "br-synthetic",
    databaseEndpoint: "b".repeat(64),
  },
  deployment: { id, origin: "https://deskohub-synthetic.vercel.app" },
});

export const recordFor = (pr = prNumber, id = deploymentId) => {
  const bytes = encodePreviewEnvironmentBinding(bindingFor(pr, id));
  if (!bytes) throw new Error("the synthetic binding must encode");
  return bytes;
};

export const base64Of = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes));

/** A Secret Manager `:access` reply for `bytes` stored at `name`. */
export const accessReply = (name: string, bytes: Uint8Array) => ({
  name,
  payload: { data: base64Of(bytes), dataCrc32c: String(crc32c(bytes)) },
});

export const jsonResponse = <Value>(value: Value, init?: ResponseInit) =>
  new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });

export interface RecordedCall {
  readonly url: string;
  readonly init: RequestInit;
}

/** An injected transport that records each call and answers with `reply`. */
export const recordingRequest = (
  reply: (call: RecordedCall) => Response | Promise<Response>
) => {
  const calls: RecordedCall[] = [];
  const request: PreviewDeploymentRecordRequest = async (url, init) => {
    const call = { url, init };
    calls.push(call);
    return reply(call);
  };
  return { calls, request };
};

/** Reader input as an untyped caller may pass it. */
export interface UntypedInput {
  prNumber?: unknown;
  deploymentId?: unknown;
  accessToken?: unknown;
  request?: unknown;
  extra?: unknown;
}

export const inputKeys = [
  "prNumber",
  "deploymentId",
  "accessToken",
  "request",
] as const;

export const validInput = (
  request: PreviewDeploymentRecordRequest
): PreviewDeploymentRecordInput => ({
  prNumber,
  deploymentId,
  accessToken: Redacted.make(syntheticToken),
  request,
});
