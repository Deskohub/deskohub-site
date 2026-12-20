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
import { isWriterConnection, maxPreviewConnectionBytes } from "./database-connection.mjs";
import { confirmInitialDatabaseVersion, databaseSecretScope, isEmptyPreviewDatabase } from "./database-version.mjs";
import { encodeAddVersionBody, runInitialSecretVersionWrite } from "./initial-secret-version.mjs";
import { accessTokenPattern, databaseEndpointPattern, isObject, isString } from "./inventory-evidence.mjs";

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const prepare = (input, state) => {
  const { desired, accessToken, request, databaseEndpoint, bytes, authorize } = isObject(input) ? input : {};
  // Snapshot everything before the first await, so a caller cannot change
  // the target or the payload while the write is in flight.
  const scope = databaseSecretScope(desired);
  if (!scope || typeof request !== "function" || typeof authorize !== "function" ||
      !isString(accessToken) || !accessTokenPattern.test(accessToken) ||
      typeof databaseEndpoint !== "string" || !databaseEndpointPattern.test(databaseEndpoint) ||
      !(bytes instanceof Uint8Array) || bytes.byteLength > maxPreviewConnectionBytes) return undefined;
  const copy = new Uint8Array(bytes);
  state.erase.push(copy);
  if (!isWriterConnection(decoder.decode(copy), databaseEndpoint)) return undefined;
  const body = encodeAddVersionBody(copy);
  state.erase.push(body);
  return {
    scope,
    accessToken,
    request,
    authorize,
    isEmpty: isEmptyPreviewDatabase,
    confirm: confirmInitialDatabaseVersion,
    buildBody: () => body,
  };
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
export const writeInitialDatabaseVersion = (input) =>
  runInitialSecretVersionWrite((state) => prepare(input, state));
