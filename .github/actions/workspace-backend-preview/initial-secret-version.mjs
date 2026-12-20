// Shared write-once Secret Manager version-1 transport and confirmation.
//
// Secret Manager has no precondition for `addVersion`, so writers never retry:
// require an empty secret, one strict `true` from `authorize` immediately
// before a single POST with a client-specified CRC-32C checksum, a reply
// naming exactly version 1 with `clientSpecifiedPayloadChecksum: true`, and
// independent confirmation against the full sole-version listing and numbered
// version metadata. Every mutable buffer registered in `state.erase` is zeroed
// on every exit. Never calls `:access`, never follows redirects, never uses
// global fetch, never logs and never throws.
import { Buffer } from "node:buffer";
import { crc32c } from "../../../packages/workspace-cloud-run/src/crc32c.mjs";
import { verifiedInitialVersion } from "./database-version.mjs";
import { parseJson, readBounded, refuse } from "./inventory-evidence.mjs";
import { authorizeRecordWrite } from "./record-storage-write.mjs";

const responseLimit = 64 * 1024;
const encoder = new TextEncoder();

// The request body for `payloadBytes`: base64 payload data and its decimal CRC-32C.
export const encodeAddVersionBody = (payloadBytes) =>
  encoder.encode(JSON.stringify({
    payload: {
      data: Buffer.from(payloadBytes.buffer, payloadBytes.byteOffset, payloadBytes.byteLength).toString("base64"),
      dataCrc32c: String(crc32c(payloadBytes)),
    },
  }));

const addVersion = async ({ scope, accessToken, request, body, state }) => {
  const signal = AbortSignal.timeout(15_000);
  state.posted = true;
  const response = await request(`${scope.url}:addVersion`, {
    method: "POST",
    redirect: "error",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body,
    signal,
  });
  if (!(response instanceof Response) || response.redirected || response.status !== 200) {
    await response?.body?.cancel?.().catch(() => {});
    return undefined;
  }
  const bytes = await readBounded(response, responseLimit, "write-unconfirmed", signal);
  state.erase.push(bytes);
  return verifiedInitialVersion(parseJson(bytes, "write-unconfirmed"), scope);
};

/**
 * Executes a validated version-1 Secret Manager write once, erasing every
 * registered mutable buffer on every exit.
 * @param {(state: { erase: Uint8Array[], posted: boolean }) => {
 *   scope: NonNullable<ReturnType<typeof import("./database-version.mjs").databaseSecretScope>>,
 *   accessToken: string,
 *   request: typeof fetch,
 *   authorize: () => Promise<boolean>,
 *   isEmpty: (source: { desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>, accessToken: string, request: typeof fetch }) => Promise<boolean>,
 *   confirm: (source: { desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>, accessToken: string, request: typeof fetch }, created: { version: "1", createTime: string, etag: string }) => Promise<boolean>,
 *   buildBody: (state: { erase: Uint8Array[], posted: boolean }) => Uint8Array,
 * } | undefined} prepare
 * @returns {Promise<{ state: "created", value: { version: "1", createTime: string, etag: string } } |
 *   { state: "refused", reason: "invalid-input" | "not-empty" | "unauthorized" | "write-unconfirmed" }>}
 */
export const runInitialSecretVersionWrite = async (prepare) => {
  const state = { erase: [], posted: false };
  try {
    const plan = prepare(state);
    if (!plan) return refuse("invalid-input");
    const { scope, accessToken, request, authorize, isEmpty, confirm, buildBody } = plan;
    const source = { desired: scope.canonical, accessToken, request };
    if (!(await isEmpty(source))) return refuse("not-empty");
    if (!(await authorizeRecordWrite(authorize))) return refuse("unauthorized");

    const body = buildBody(state);
    let created;
    try {
      created = await addVersion({ scope, accessToken, request, body, state });
    } catch {
      created = undefined;
    }
    if (!created) return refuse("write-unconfirmed");

    // The reply alone does not prove a first write: the secret must hold that
    // same version and nothing else.
    if (!(await confirm(source, created))) {
      return refuse("write-unconfirmed");
    }
    return { state: "created", value: created };
  } catch {
    return refuse(state.posted ? "write-unconfirmed" : "invalid-input");
  } finally {
    for (const bytes of state.erase) bytes.fill(0);
  }
};
