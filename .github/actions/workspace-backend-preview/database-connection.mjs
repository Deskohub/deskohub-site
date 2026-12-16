import { previewDatabaseEndpoint } from "../../../packages/workspace-cloud-run/src/preview-identity.mjs";

// A canonical connection is ASCII, so both forms have the same size limit.
export const maxPreviewConnectionBytes = 1024;

// A canonical pooled owner URI: no percent-encoding anywhere, an optional
// standard port and only the two fixed TLS parameters.
const connectionPattern =
  /^postgresql:\/\/neondb_owner:([A-Za-z0-9._~-]{1,512})@([a-z0-9.-]{1,253})(?::5432)?\/neondb\?([a-z_=&]{1,64})$/;
const connectionParameters = new Set(["sslmode=require", "channel_binding=require"]);

/** Whether `uri` is the canonical pooled owner URI of exactly this writer. */
export const isWriterConnection = (uri, databaseEndpoint, pooledHost) => {
  const match = typeof uri === "string" && uri.length <= maxPreviewConnectionBytes ? connectionPattern.exec(uri) : null;
  if (!match || !match[2].split(".")[0].endsWith("-pooler") ||
      (pooledHost !== undefined && match[2] !== pooledHost)) return false;
  const parameters = match[3].split("&");
  if (
    !parameters.includes("sslmode=require") ||
    new Set(parameters).size !== parameters.length ||
    !parameters.every((parameter) => connectionParameters.has(parameter))
  ) {
    return false;
  }
  // The WHATWG parser must read the same parts back without normalizing any.
  const url = URL.canParse(uri) ? new URL(uri) : undefined;
  return (
    url?.protocol === "postgresql:" &&
    url.username === "neondb_owner" &&
    url.password === match[1] &&
    url.hostname === match[2] &&
    (url.port === "" || url.port === "5432") &&
    url.pathname === "/neondb" &&
    url.search === `?${match[3]}` &&
    url.hash === "" &&
    typeof databaseEndpoint === "string" && previewDatabaseEndpoint(uri) === databaseEndpoint
  );
};
