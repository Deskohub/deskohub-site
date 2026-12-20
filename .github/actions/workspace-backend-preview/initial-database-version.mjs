// Writes the first version of one PR's database secret.
//
// `writeInitialDatabaseVersion` stores the verified pooled connection for the
// PR's own Neon endpoint as version 1 of the PR's `<environment ID>-database`
// secret in the fixed sandbox project. Secret Manager has no precondition for
// `addVersion`, so the writer never retries: it requires an empty secret, one
// strict `true` from `authorize` immediately before a single POST, a reply
// naming exactly version 1 with a client-specified checksum, and a re-read
// listing that holds that same version alone. The numbered metadata must
// independently agree with both responses.
//
// It copies `bytes` before its first await and erases every local byte copy
// on every outcome. Erasing the caller's buffer is the caller's job. It never
// calls `:access`, never follows a redirect, never uses the global fetch and
// never logs, returns or persists the connection, the token or a provider
// reply. It never throws.
//
// Reasons: `invalid-input`, `not-empty`, `unauthorized`, `write-unconfirmed`.
// Only `write-unconfirmed` may follow a request that changed the secret.
import { Buffer } from "node:buffer";
import { isWriterConnection, maxPreviewConnectionBytes } from "./database-connection.mjs";
import { crc32c } from "../../../packages/workspace-cloud-run/src/crc32c.mjs";
import { confirmInitialDatabaseVersion, databaseSecretScope, isEmptyPreviewDatabase, verifiedInitialVersion } from "./database-version.mjs";
import { accessTokenPattern, databaseEndpointPattern, isObject, isString, parseJson, readBounded, refuse } from "./inventory-evidence.mjs";
import { authorizeRecordWrite } from "./record-storage-write.mjs";

const responseLimit = 64 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// The request body for `copy`: base64 payload data and its decimal CRC-32C.
const addVersionBody = (copy) => new TextEncoder().encode(JSON.stringify({
  payload: {
    data: Buffer.from(copy.buffer, copy.byteOffset, copy.byteLength).toString("base64"),
    dataCrc32c: String(crc32c(copy)),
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

const write = async (input, state) => {
  const { desired, accessToken, request, databaseEndpoint, bytes, authorize } = isObject(input) ? input : {};
  // Snapshot everything before the first await, so a caller cannot change
  // the target or the payload while the write is in flight.
  const scope = databaseSecretScope(desired);
  if (!scope || typeof request !== "function" || typeof authorize !== "function" ||
      !isString(accessToken) || !accessTokenPattern.test(accessToken) ||
      typeof databaseEndpoint !== "string" || !databaseEndpointPattern.test(databaseEndpoint) ||
      !(bytes instanceof Uint8Array) || bytes.byteLength > maxPreviewConnectionBytes) return refuse("invalid-input");
  const copy = new Uint8Array(bytes);
  state.erase.push(copy);
  if (!isWriterConnection(decoder.decode(copy), databaseEndpoint)) return refuse("invalid-input");
  const body = addVersionBody(copy);
  state.erase.push(body);

  const source = { desired: scope.canonical, accessToken, request };
  if (!(await isEmptyPreviewDatabase(source))) return refuse("not-empty");
  if (!(await authorizeRecordWrite(authorize))) return refuse("unauthorized");

  let created;
  try {
    created = await addVersion({ scope, accessToken, request, body, state });
  } catch {
    created = undefined;
  }
  if (!created) return refuse("write-unconfirmed");

  // The reply alone does not prove a first write: the secret must hold that
  // same version and nothing else.
  if (!await confirmInitialDatabaseVersion(source, created)) {
    return refuse("write-unconfirmed");
  }
  return { state: "created", value: created };
};

/**
 * Stores the verified pooled connection as version 1 of the PR's empty
 * database secret.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   accessToken: string,
 *   request: typeof fetch,
 *   databaseEndpoint: string,
 *   bytes: Uint8Array,
 *   authorize: () => Promise<boolean>,
 * }} input
 * @returns {Promise<{ state: "created", value: { version: "1", createTime: string, etag: string } } |
 *   { state: "refused", reason: "invalid-input" | "not-empty" | "unauthorized" | "write-unconfirmed" }>}
 */
export const writeInitialDatabaseVersion = async (input) => {
  const state = { erase: [], posted: false };
  try {
    return await write(input, state);
  } catch {
    return refuse(state.posted ? "write-unconfirmed" : "invalid-input");
  } finally {
    for (const bytes of state.erase) bytes.fill(0);
  }
};
