// Offline, unmounted node-postgres connector for trusted E2E coordinator lease
// reads. Builds a fresh single-use client per read against an independently
// pinned direct non-pooled Neon endpoint and hands it to `createLeaseReader`
// only after verifying the live database, session and effective role, primary
// state and read-only session settings.
import { checkServerIdentity } from "node:tls";
import { types } from "node:util";
import { previewDatabaseEndpoint } from "../../../packages/workspace-cloud-run/src/preview-identity.mjs";
import { isDirectEndpointHost, maxPreviewConnectionBytes } from "./database-connection.mjs";
import { copyDataFields, databaseEndpointPattern, isObject } from "./inventory-evidence.mjs";

export const coordinatorDatabase = "neondb";
export const coordinatorRole = "workspace_e2e_lease_reader";
export const coordinatorApplicationName = "workspace-preview-lease-reader";

const coordinatorPort = 5432;
const connectTimeoutMs = 10_000;
const queryTimeoutMs = 5_000;
const readOnlySessionOptions = "-c default_transaction_read_only=on";

const inputFields = ["Client", "connectionString", "expectedEndpoint"];
const sessionFields = [
  "current_database",
  "session_role",
  "effective_role",
  "primary_server",
  "default_transaction_read_only",
  "transaction_read_only",
];

// A canonical direct reader URI: no percent-encoding, optional standard port
// and one TLS mode. The driver negotiates channel binding when offered,
// so never accept a URI promising that the driver will require it.
const connectionPattern =
  /^postgresql:\/\/workspace_e2e_lease_reader:([A-Za-z0-9._~-]{1,512})@([a-z0-9.-]{1,253})(?::5432)?\/neondb\?([a-z_=&-]{1,64})$/;
const tlsModes = new Set(["sslmode=require", "sslmode=verify-full"]);

export const sessionCheckQuery = [
  "SELECT",
  "  pg_catalog.current_database()::text AS current_database,",
  "  session_user::text AS session_role,",
  "  current_user::text AS effective_role,",
  "  NOT pg_catalog.pg_is_in_recovery() AS primary_server,",
  "  pg_catalog.current_setting('default_transaction_read_only') AS default_transaction_read_only,",
  "  pg_catalog.current_setting('transaction_read_only') AS transaction_read_only",
].join("\n");

const snapshot = (value, names) => (types.isProxy(value) ? undefined : copyDataFields(value, names));
const unavailable = () => new Error("Coordinator connection unavailable");

const parseCoordinatorConnection = (connectionString, expectedEndpoint) => {
  if (
    typeof expectedEndpoint !== "string" ||
    !databaseEndpointPattern.test(expectedEndpoint) ||
    typeof connectionString !== "string" ||
    connectionString.length > maxPreviewConnectionBytes
  ) {
    return undefined;
  }
  const match = connectionPattern.exec(connectionString);
  if (!match) return undefined;

  const [, password, host, query] = match;
  if (!tlsModes.has(query)) return undefined;

  if (!isDirectEndpointHost(host)) return undefined;

  // Require the WHATWG URL parser to read the exact same parts back unchanged.
  const url = URL.canParse(connectionString) ? new URL(connectionString) : undefined;
  if (
    url?.protocol !== "postgresql:" ||
    url.username !== coordinatorRole ||
    url.password !== password ||
    url.hostname !== host ||
    (url.port !== "" && url.port !== String(coordinatorPort)) ||
    url.pathname !== `/${coordinatorDatabase}` ||
    url.search !== `?${query}` ||
    url.hash !== ""
  ) {
    return undefined;
  }

  if (previewDatabaseEndpoint(connectionString) !== expectedEndpoint) return undefined;
  return { host, password };
};

// Use structured connection fields so neither URL parameters nor ambient
// PG* process environment variables can override host, role, TLS or options.
const buildClientConfig = (host, password) => ({
  host,
  port: coordinatorPort,
  user: coordinatorRole,
  password,
  database: coordinatorDatabase,
  application_name: coordinatorApplicationName,
  fallback_application_name: coordinatorApplicationName,
  options: readOnlySessionOptions,
  client_encoding: "UTF8",
  keepAlive: false,
  sslnegotiation: "postgres",
  enableChannelBinding: true,
  connectionTimeoutMillis: connectTimeoutMs,
  query_timeout: queryTimeoutMs,
  statement_timeout: queryTimeoutMs,
  lock_timeout: queryTimeoutMs,
  idle_in_transaction_session_timeout: queryTimeoutMs,
  ssl: {
    rejectUnauthorized: true,
    servername: host,
    minVersion: "TLSv1.2",
    checkServerIdentity: (hostname, certificate) =>
      hostname === host ? checkServerIdentity(host, certificate) : new Error("Coordinator TLS hostname mismatch"),
  },
});

const isVerifiedSession = (result) => {
  if (!isObject(result) || types.isProxy(result)) return false;
  const rowsDescriptor = Object.getOwnPropertyDescriptor(result, "rows");
  if (!rowsDescriptor?.enumerable || !Object.hasOwn(rowsDescriptor, "value")) return false;
  const rows = rowsDescriptor.value;
  if (!Array.isArray(rows) || types.isProxy(rows) || rows.length !== 1) return false;
  const firstDescriptor = Object.getOwnPropertyDescriptor(rows, "0");
  if (!firstDescriptor?.enumerable || !Object.hasOwn(firstDescriptor, "value")) return false;
  const row = snapshot(firstDescriptor.value, sessionFields);
  return (
    row !== undefined &&
    row.current_database === coordinatorDatabase &&
    row.session_role === coordinatorRole &&
    row.effective_role === coordinatorRole &&
    row.primary_server === true &&
    row.default_transaction_read_only === "on" &&
    row.transaction_read_only === "on"
  );
};

const endQuietly = async (client) => {
  try {
    if (typeof client?.end === "function") await client.end();
  } catch {
    // Discard cleanup errors so connection details never leak.
  }
};

/**
 * Creates a `connectCoordinator` callback for `createLeaseReader`, or returns
 * `undefined` when the input snapshot or connection target fails validation.
 *
 * @param {{
 *   Client: new (config: Record<string, unknown>) => {
 *     connect: () => Promise<unknown>,
 *     query: (sql: string, values?: readonly unknown[]) => Promise<{ rows: unknown[] }>,
 *     end: () => Promise<unknown>,
 *     on: (event: string, listener: (...args: unknown[]) => void) => unknown,
 *   },
 *   connectionString: string,
 *   expectedEndpoint: string,
 * }} input
 */
export function createCoordinatorConnector(input) {
  try {
    const fields = snapshot(input, inputFields);
    if (!fields) return undefined;
    const { Client, connectionString, expectedEndpoint } = fields;
    if (typeof Client !== "function" || types.isProxy(Client) || !isObject(Client.prototype)) return undefined;
    const target = parseCoordinatorConnection(connectionString, expectedEndpoint);
    if (!target) return undefined;
    const { host, password } = target;

    return async () => {
      let client;
      let connectionError = false;
      let handedOff = false;
      try {
        client = new Client(buildClientConfig(host, password));
        if (
          !isObject(client) ||
          typeof client.connect !== "function" ||
          typeof client.query !== "function" ||
          typeof client.end !== "function" ||
          typeof client.on !== "function"
        ) {
          throw unavailable();
        }
        // Keep an error listener attached before connect and through handoff so
        // asynchronous pg socket failures cannot crash the process or pass checks.
        client.on("error", () => {
          connectionError = true;
        });
        await client.connect();
        if (connectionError) throw unavailable();
        const session = await client.query(sessionCheckQuery);
        if (connectionError || !isVerifiedSession(session)) throw unavailable();
        handedOff = true;
        return client;
      } catch {
        throw unavailable();
      } finally {
        if (!handedOff) await endQuietly(client);
      }
    };
  } catch {
    return undefined;
  }
}
