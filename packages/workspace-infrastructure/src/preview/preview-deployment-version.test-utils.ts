import { crc32c } from "@deskohub/workspace-cloud-run/crc32c";
import { previewDeploymentRecordName } from "@deskohub/workspace-cloud-run/preview-deployment-record";
import { previewSandboxRegion } from "@deskohub/workspace-cloud-run/preview-environment";
import {
  encodePreviewEnvironmentBinding,
  type PreviewEnvironmentBinding,
} from "@deskohub/workspace-cloud-run/preview-environment-binding";

export const syntheticToken = "ya29.synthetic-token_value~1";
export const prNumber = 1878;
export const deploymentId = "dpl_synthetic";
export const siblingDeploymentId = "dpl_sibling";
export const priorDeploymentId = "dpl_prior";

export const bindingFor = (
  pr: number,
  id: string,
  headRef = "feat/preview",
  commitSha = "a".repeat(40)
): PreviewEnvironmentBinding => ({
  expected: {
    prNumber: pr,
    headRef,
    commitSha,
    deploymentId: id,
    neonBranchId: "br-synthetic",
    databaseEndpoint: "b".repeat(64),
  },
  deployment: { id, origin: "https://deskohub-synthetic.vercel.app" },
});

export const recordFor = (
  pr = prNumber,
  id = deploymentId,
  headRef?: string,
  commitSha?: string
) => {
  const bytes = encodePreviewEnvironmentBinding(
    bindingFor(pr, id, headRef, commitSha)
  );
  if (!bytes) throw new Error("the synthetic binding must encode");
  return bytes;
};

export const versionNameOf = (pr = prNumber, id = deploymentId) => {
  const name = previewDeploymentRecordName(pr, id);
  if (!name) throw new Error("the synthetic deployment must have a name");
  return name;
};

export const secretUrlOf = (pr = prNumber, id = deploymentId) =>
  `https://secretmanager.googleapis.com/v1/${versionNameOf(pr, id).slice(0, -"/versions/1".length)}`;

export const listUrlOf = (pr = prNumber, id = deploymentId) =>
  `${secretUrlOf(pr, id)}/versions?pageSize=2`;
export const pointUrlOf = (pr = prNumber, id = deploymentId) =>
  `${secretUrlOf(pr, id)}/versions/1`;
export const addVersionUrlOf = (pr = prNumber, id = deploymentId) =>
  `${secretUrlOf(pr, id)}:addVersion`;

/** A JSON value, as a provider reply carries it. */
export type Json =
  | null
  | boolean
  | number
  | string
  | readonly Json[]
  | JsonObject;
export interface JsonObject {
  readonly [key: string]: Json | undefined;
}

export const createTime = "2026-12-17T12:00:00.123456Z";
export const etag = '"16a1b2c3d4e5f6"';

/** SecretVersion metadata as Secret Manager reports it, never a payload. */
export const versionMetadata = (
  name: string,
  overrides: JsonObject = {}
): JsonObject => ({
  name,
  createTime,
  state: "ENABLED",
  replicationStatus: {
    userManaged: { replicas: [{ location: previewSandboxRegion }] },
  },
  etag,
  clientSpecifiedPayloadChecksum: true,
  ...overrides,
});

export const jsonResponse = (value: Json, init?: ResponseInit) =>
  new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });

export interface RecordedCall {
  readonly url: string;
  readonly method: string;
  readonly init: RequestInit;
  /** A copy of the byte body taken when the call was made. */
  readonly body: string | undefined;
}

export type VersionRequest = (
  url: string,
  init: RequestInit
) => Promise<Response>;

/** An injected transport that records each call and answers with `reply`. */
export const recordingRequest = (
  reply: (call: RecordedCall) => Response | Promise<Response>
) => {
  const calls: RecordedCall[] = [];
  const request: VersionRequest = async (url, init) => {
    const { body } = init;
    const call = {
      url,
      method: String(init.method),
      init,
      body:
        body instanceof Uint8Array
          ? new TextDecoder().decode(new Uint8Array(body))
          : undefined,
    };
    calls.push(call);
    return reply(call);
  };
  return { calls, request };
};

/**
 * A synthetic Secret Manager holding the versions of one deployment's runtime
 * secret. `versions` lists the metadata it reports; POST appends the next.
 */
export const syntheticProvider = (
  options: {
    readonly pr?: number;
    readonly id?: string;
    readonly versions?: JsonObject[];
    readonly createdAt?: () => string;
  } = {}
) => {
  const pr = options.pr ?? prNumber;
  const id = options.id ?? deploymentId;
  const secret = secretUrlOf(pr, id);
  const parent = versionNameOf(pr, id).slice(0, -"/versions/1".length);
  const versions = [...(options.versions ?? [])];
  const payloads: string[] = [];
  const recorder = recordingRequest((call) => {
    if (call.method === "GET" && call.url === listUrlOf(pr, id)) {
      return jsonResponse(
        versions.length === 0
          ? {}
          : { versions: [...versions].reverse(), totalSize: versions.length }
      );
    }
    const point = /\/versions\/([1-9][0-9]*)$/.exec(call.url);
    if (call.method === "GET" && point && call.url.startsWith(`${secret}/`)) {
      const found = versions.find(
        (version) => version.name === `${parent}/versions/${point[1]}`
      );
      return found
        ? jsonResponse(found)
        : jsonResponse({ error: { code: 404 } }, { status: 404 });
    }
    if (call.method === "POST" && call.url === `${secret}:addVersion`) {
      const created = versionMetadata(
        `${parent}/versions/${versions.length + 1}`,
        { createTime: options.createdAt?.() ?? createTime }
      );
      versions.push(created);
      payloads.push(call.body ?? "");
      return jsonResponse(created);
    }
    return jsonResponse({ error: { code: 400 } }, { status: 400 });
  });
  return { ...recorder, versions, payloads, parent };
};

/** The JSON body the adapter must POST for `record`. */
export const addVersionBodyFor = (record: Uint8Array) =>
  JSON.stringify({
    payload: {
      data: btoa(String.fromCharCode(...record)),
      dataCrc32c: String(crc32c(record)),
    },
  });
