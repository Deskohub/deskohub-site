// Version 1 of one Vercel deployment's runtime secret, the provider record
// of the trusted controller's preview environment binding.
//
// The controller passes only the canonical binding record it trusts. The
// target is derived from that record alone: version 1 of the deployment's
// runtime secret in the sandbox project, by project number, as
// `previewDeploymentRecordName` names it. No caller path, key, version or
// destination is taken. Each call snapshots its input before the first await.
//
// `writePreviewDeploymentVersion` follows the database secret writer: a
// complete empty listing, one strict `true` from `authorize` immediately
// before a single POST to `:addVersion`, then a re-read listing that holds
// the same version alone and an independent point read that agrees. Secret
// Manager has no precondition for `addVersion`, so the POST is never
// repeated. The authorizer receives no arguments: it never sees the token or
// payload.
//
// `readPreviewDeploymentVersion` does the same listing and point read with
// GETs only. `unusedPreviewDeploymentVersion` is `true` only for one complete
// empty listing.
//
// None of them call `:access` or IAM, follow a redirect, retry, use the global
// fetch, read the environment, log or throw. Every request is bounded to
// 15 seconds and every reply to 64 KiB. Byte buffers the adapter makes are
// erased on every outcome. Any doubt is `undefined` (or `false`).
import { Buffer } from "node:buffer";
import { crc32c } from "@deskohub/workspace-cloud-run/crc32c";
import { ownDataFields } from "@deskohub/workspace-cloud-run/data-fields";
import {
  decodePreviewEnvironmentBinding,
  encodePreviewEnvironmentBinding,
} from "@deskohub/workspace-cloud-run/preview-environment-binding";
import {
  accessTokenPattern,
  readBoundedBody,
  untilAborted,
} from "@deskohub/workspace-cloud-run/preview-provider";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { deploymentVersionScope } from "../../../../.github/actions/workspace-backend-preview/deployment-version-scope.mjs";

/** Sends one request. It must not follow redirects or cache the reply. */
export type PreviewDeploymentVersionRequest = (
  url: string,
  init: RequestInit
) => Promise<Response>;

export interface PreviewDeploymentVersionInput {
  /** The canonical binding record from the trusted controller runtime. */
  readonly record: Uint8Array;
  readonly accessToken: string;
  readonly request: PreviewDeploymentVersionRequest;
}

export interface PreviewDeploymentVersionWrite
  extends PreviewDeploymentVersionInput {
  /** The version adder is never used for a metadata read. */
  readonly versionAccessToken: string;
  /** Rechecked by the controller immediately before the POST. */
  readonly authorize: () => Promise<boolean>;
}

export interface PreviewDeploymentVersion {
  readonly version: "1";
  readonly createTime: string;
  readonly etag: string;
}

const timeoutMs = 15_000;
const responseLimit = 64 * 1024;
// Room for a second version: a lone version 1 must be the whole history.
const listing = "/versions?pageSize=2";
const point = "/versions/1";
const strict = { onExcessProperty: "error" } as const;

const readFields = {
  record: Schema.declare((u): u is Uint8Array => u instanceof Uint8Array),
  accessToken: Schema.String.check(Schema.isPattern(accessTokenPattern)),
  request: Schema.declare(
    (u): u is PreviewDeploymentVersionRequest => u instanceof Function
  ),
};
const decodeRead = Schema.decodeUnknownOption(
  Schema.Struct(readFields),
  strict
);
const decodeWrite = Schema.decodeUnknownOption(
  Schema.Struct({
    ...readFields,
    versionAccessToken: readFields.accessToken,
    authorize: Schema.declare(
      (u): u is PreviewDeploymentVersionWrite["authorize"] =>
        u instanceof Function
    ),
  }),
  strict
);

// Synchronous, so a caller cannot change the target while a request is in
// flight. The binding is decoded from an own copy of the record.
const targetOf = (fields: PreviewDeploymentVersionInput) => {
  const binding = decodePreviewEnvironmentBinding(fields.record);
  if (!binding) return undefined;
  const scope = deploymentVersionScope(binding.expected);
  if (!scope) return undefined;
  return Object.freeze({
    binding,
    ...scope,
    token: fields.accessToken,
    request: fields.request,
  });
};
type Target = NonNullable<ReturnType<typeof targetOf>>;

const readTarget = (input: PreviewDeploymentVersionInput) => {
  const fields = ownDataFields(input);
  const decoded = fields && Option.getOrUndefined(decodeRead(fields));
  return decoded && targetOf(decoded);
};

// A genuine Response whose fields all come from the intrinsic accessors.
const isIntrinsicResponse = (response: Response) =>
  response instanceof Response &&
  Object.getPrototypeOf(response) === Response.prototype &&
  Reflect.ownKeys(response).length === 0;

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// The reply text of one exchange, or undefined.
const exchange = async (
  target: Target,
  url: string,
  init: RequestInit,
  erase: Uint8Array[],
  signal: AbortSignal
) => {
  const { request } = target;
  const response = await request(url, {
    ...init,
    redirect: "error",
    cache: "no-store",
    signal,
  });
  if (!isIntrinsicResponse(response)) return undefined;
  if (
    response.type === "error" ||
    response.redirected ||
    response.status !== 200 ||
    (response.url !== "" && response.url !== url)
  ) {
    void response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  const bytes = await readBoundedBody(response, responseLimit, signal);
  erase.push(bytes);
  return decoder.decode(bytes);
};

/** One bounded exchange. `undefined` for any failure, including a timeout. */
const send = async (
  target: Target,
  path: string,
  init: RequestInit,
  erase: Uint8Array[]
) => {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    return await untilAborted(
      exchange(target, `${target.url}${path}`, init, erase, signal),
      signal
    );
  } catch {
    return undefined;
  }
};

const get = (target: Target, path: string, erase: Uint8Array[]) =>
  send(
    target,
    path,
    {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${target.token}`,
      },
    },
    erase
  );

// Output fields of a SecretVersion. `payload`, destruction times and
// anything new are doubt. The shared verifier owns each value rule.
const VersionMetadata = Schema.Struct({
  name: Schema.String,
  createTime: Schema.String,
  state: Schema.String,
  replicationStatus: Schema.Unknown,
  etag: Schema.String,
  clientSpecifiedPayloadChecksum: Schema.optionalKey(Schema.Boolean),
});
type VersionMetadata = typeof VersionMetadata.Type;

const decodeEmptyListing = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      versions: Schema.optionalKey(Schema.Tuple([])),
      totalSize: Schema.optionalKey(Schema.Literal(0)),
    })
  ),
  strict
);
// One complete page, without a continuation, holding a single version.
const decodeSoleListing = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      versions: Schema.Tuple([VersionMetadata]),
      totalSize: Schema.optionalKey(Schema.Literal(1)),
    })
  ),
  strict
);
const decodeVersion = Schema.decodeUnknownOption(
  Schema.fromJsonString(VersionMetadata),
  strict
);

/** Exactly this deployment's version 1, under the metadata contract. */
const verifiedVersion = (
  target: Target,
  metadata: VersionMetadata | undefined
): PreviewDeploymentVersion | undefined => {
  return target.verify(metadata);
};

const sameVersion = (
  left: PreviewDeploymentVersion,
  right: PreviewDeploymentVersion
) => left.createTime === right.createTime && left.etag === right.etag;

// The listing proves the history; the point read independently proves the
// version. Both must agree with `expected` when given.
const confirmedVersion = async (
  target: Target,
  erase: Uint8Array[],
  expected?: PreviewDeploymentVersion
) => {
  const listed = await get(target, listing, erase);
  const fromList =
    listed === undefined
      ? undefined
      : verifiedVersion(
          target,
          Option.getOrUndefined(decodeSoleListing(listed))?.versions[0]
        );
  if (!fromList || (expected && !sameVersion(fromList, expected))) {
    return undefined;
  }
  const read = await get(target, point, erase);
  const fromPoint =
    read === undefined
      ? undefined
      : verifiedVersion(target, Option.getOrUndefined(decodeVersion(read)));
  return fromPoint && sameVersion(fromList, fromPoint) ? fromPoint : undefined;
};

const isUnused = async (target: Target, erase: Uint8Array[]) => {
  const listed = await get(target, listing, erase);
  return listed !== undefined && Option.isSome(decodeEmptyListing(listed));
};

const authorized = async (authorize: () => Promise<boolean>) => {
  try {
    return (await Reflect.apply(authorize, undefined, [])) === true;
  } catch {
    return false;
  }
};

// The `:addVersion` body for the canonical record: base64 data and its
// decimal CRC-32C.
const addVersionBody = (payload: Uint8Array) =>
  new TextEncoder().encode(
    JSON.stringify({
      payload: {
        data: Buffer.from(
          payload.buffer,
          payload.byteOffset,
          payload.byteLength
        ).toString("base64"),
        dataCrc32c: String(crc32c(payload)),
      },
    })
  );

const write = async (
  input: PreviewDeploymentVersionWrite,
  erase: Uint8Array[]
) => {
  const fields = ownDataFields(input);
  const decoded = fields && Option.getOrUndefined(decodeWrite(fields));
  const target = decoded && targetOf(decoded);
  if (!decoded || !target || decoded.versionAccessToken === decoded.accessToken)
    return undefined;
  // Re-encode from the frozen binding, never from the caller's buffer.
  const payload = encodePreviewEnvironmentBinding(target.binding);
  if (!payload) return undefined;
  erase.push(payload);
  const body = addVersionBody(payload);
  erase.push(body);

  if (!(await isUnused(target, erase))) return undefined;
  if (!(await authorized(decoded.authorize))) return undefined;

  const created = await send(
    target,
    ":addVersion",
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${decoded.versionAccessToken}`,
        "Content-Type": "application/json",
      },
      body,
    },
    erase
  );
  const version =
    created === undefined
      ? undefined
      : verifiedVersion(target, Option.getOrUndefined(decodeVersion(created)));
  // The reply alone does not prove a first write: the secret must hold that
  // same version and nothing else.
  return version ? confirmedVersion(target, erase, version) : undefined;
};

const erasing = async <Result>(
  run: (erase: Uint8Array[]) => Promise<Result>,
  fallback: Result
) => {
  const erase: Uint8Array[] = [];
  try {
    return await run(erase);
  } catch {
    return fallback;
  } finally {
    for (const bytes of erase) bytes.fill(0);
  }
};

/**
 * Stores the trusted controller's canonical binding record as version 1 of
 * its deployment's empty runtime secret. The frozen version, or `undefined`
 * when the write was refused or cannot be confirmed. Never throws.
 */
export const writePreviewDeploymentVersion = (
  input: PreviewDeploymentVersionWrite
): Promise<PreviewDeploymentVersion | undefined> =>
  erasing((erase) => write(input, erase), undefined);

/**
 * The frozen metadata of version 1 of the record's runtime secret when one
 * complete listing holds it alone and an independent point read agrees, or
 * `undefined`. GET only. Never throws.
 */
export const readPreviewDeploymentVersion = (
  input: PreviewDeploymentVersionInput
): Promise<PreviewDeploymentVersion | undefined> =>
  erasing(async (erase) => {
    const target = readTarget(input);
    return target ? confirmedVersion(target, erase) : undefined;
  }, undefined);

/**
 * Whether the record's runtime secret has no version in any state, by one
 * complete empty listing. `false` on any doubt. Never throws.
 */
export const unusedPreviewDeploymentVersion = (
  input: PreviewDeploymentVersionInput
): Promise<boolean> =>
  erasing(async (erase) => {
    const target = readTarget(input);
    return target ? isUnused(target, erase) : false;
  }, false);
