import { previewDatabaseEndpoint } from "../../../packages/workspace-cloud-run/src/preview-identity.mjs";
import { copyDataFields, databaseEndpointPattern } from "./inventory-evidence.mjs";

// A canonical connection is ASCII, so both forms have the same size limit.
export const maxPreviewConnectionBytes = 1024;

// A canonical owner URI: no percent-encoding anywhere, an optional standard
// port and only the two fixed TLS parameters.
const connectionPattern =
  /^postgresql:\/\/neondb_owner:([A-Za-z0-9._~-]{1,512})@([a-z0-9.-]{1,253})(?::5432)?\/neondb\?([a-z_=&]{1,64})$/;
const connectionParameters = new Set(["sslmode=require", "channel_binding=require"]);

// A DNS label: 1–63 lowercase letters, digits and inner hyphens.
const dnsLabelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// A canonical Neon endpoint ID, which is never itself a pooler host label.
const endpointIdPattern = /^ep-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const poolerSuffix = "-pooler";

const isEndpointId = (id) =>
  typeof id === "string" && endpointIdPattern.test(id) && !id.endsWith(poolerSuffix);

const isNeonHost = (host, firstLabel) => {
  if (typeof host !== "string" || host.length > 253) return false;
  const labels = host.split(".");
  return (
    labels.length >= 4 &&
    labels[0] === firstLabel &&
    labels.at(-2) === "neon" &&
    labels.at(-1) === "tech" &&
    labels.every((label) => dnsLabelPattern.test(label))
  );
};

/** The direct host must survive previewDatabaseEndpoint's pooler normalization unchanged. */
export const isDirectEndpointHost = (host) => {
  if (typeof host !== "string" || host.includes(`${poolerSuffix}.`)) return false;
  const [id] = host.split(".", 1);
  return isEndpointId(id) && isNeonHost(host, id);
};

/** A canonical Neon pooler host for this exact endpoint ID. */
export const isPooledEndpointHost = (endpointId, pooledHost) =>
  isEndpointId(endpointId) && isNeonHost(pooledHost, `${endpointId}${poolerSuffix}`);

/** The host of a canonical owner URI, or `undefined` for any other value. */
const canonicalConnectionHost = (uri) => {
  const match = typeof uri === "string" && uri.length <= maxPreviewConnectionBytes ? connectionPattern.exec(uri) : null;
  if (!match) return undefined;
  const parameters = match[3].split("&");
  if (
    !parameters.includes("sslmode=require") ||
    new Set(parameters).size !== parameters.length ||
    !parameters.every((parameter) => connectionParameters.has(parameter))
  ) {
    return undefined;
  }
  // The WHATWG parser must read the same parts back without normalizing any.
  const url = URL.canParse(uri) ? new URL(uri) : undefined;
  return url?.protocol === "postgresql:" &&
    url.username === "neondb_owner" &&
    url.password === match[1] &&
    url.hostname === match[2] &&
    (url.port === "" || url.port === "5432") &&
    url.pathname === "/neondb" &&
    url.search === `?${match[3]}` &&
    url.hash === ""
    ? match[2]
    : undefined;
};

/** Whether `uri` is the canonical pooled owner URI of exactly this writer. */
export const isWriterConnection = (uri, databaseEndpoint, pooledHost) => {
  const host = canonicalConnectionHost(uri);
  return (
    host !== undefined &&
    host.split(".")[0].endsWith(poolerSuffix) &&
    (pooledHost === undefined || host === pooledHost) &&
    typeof databaseEndpoint === "string" &&
    previewDatabaseEndpoint(uri) === databaseEndpoint
  );
};

const pairFields = ["direct", "pooled", "databaseEndpoint"];

/**
 * Whether `direct` and `pooled` are the canonical direct and pooled owner URIs
 * of the one writer whose fingerprint is `databaseEndpoint`.
 *
 * The input must be a plain object with exactly these three own enumerable
 * data properties; accessors are never invoked. Both URIs must be canonical
 * owner URIs, each with its own TLS parameters in any order. The pooled host
 * must be `<endpoint ID>-pooler.<labels>.neon.tech` and the direct host the
 * same without `-pooler`. Passwords are not compared. Never throws.
 *
 * @param {{ direct: string, pooled: string, databaseEndpoint: string }} input
 * @returns {boolean}
 */
export const isPreviewConnectionPair = (input) => {
  try {
    const fields = copyDataFields(input, pairFields);
    if (!fields) return false;
    const { direct, pooled, databaseEndpoint } = fields;
    if (typeof databaseEndpoint !== "string" || !databaseEndpointPattern.test(databaseEndpoint)) return false;
    const directHost = canonicalConnectionHost(direct);
    const pooledHost = canonicalConnectionHost(pooled);
    if (directHost === undefined || pooledHost === undefined) return false;
    const endpointId = directHost.split(".", 1)[0];
    return (
      isPooledEndpointHost(endpointId, pooledHost) &&
      pooledHost === `${endpointId}${poolerSuffix}${directHost.slice(endpointId.length)}` &&
      previewDatabaseEndpoint(direct) === databaseEndpoint &&
      previewDatabaseEndpoint(pooled) === databaseEndpoint
    );
  } catch {
    return false;
  }
};
