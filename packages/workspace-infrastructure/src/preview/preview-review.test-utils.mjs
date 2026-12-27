import { previewProviderCredentialKeys } from "../../../../.github/actions/workspace-backend-preview/provider-inventory.mjs";

// The sandbox records all provider calls, including the read-only policy
// lookups and Vercel credential exchange which use POST. Secret access is
// never a metadata lookup, even when it uses GET.
export function isPreviewMetadataRead({ method, host, path }) {
  if (method === "GET") return !path.endsWith(":access");
  if (method !== "POST") return false;
  return (host === "api.vercel.com" && path === "/v2/oauth/access_token") ||
    (host.endsWith(".googleapis.com") && path.endsWith(":getIamPolicy"));
}

const readerFieldNames = Object.freeze([
  "env",
  "credentials",
  "workflowId",
  "neonProjectId",
  "request",
  "readPr",
  "connectCoordinator",
  "approvalAccessToken",
  "sandboxAccessToken",
  "deploymentRequestToken",
  "receiptAccessToken",
  "changeAccessToken",
  "progressAccessToken",
]);

/**
 * Pick only the strict reader fields `planPreviewRequest` accepts (plus
 * `bindingJournalToken` when present on `source`), cloning `env` and
 * `credentials` so tests can vary fields without mutating shared fixtures.
 */
export function readerInput(source, overrides = {}) {
  const picked = {};
  for (const field of readerFieldNames) {
    picked[field] =
      field === "env" || field === "credentials"
        ? structuredClone(source[field])
        : source[field];
  }
  if (Object.hasOwn(source, "bindingJournalToken")) {
    picked.bindingJournalToken = source.bindingJournalToken;
  }
  return { ...picked, ...overrides };
}

/**
 * Wrap `request` to record any non-metadata-read call (any write, upload,
 * secret `:access` read, or unexpected POST/PUT/PATCH/DELETE) and optionally
 * run a test hook per request.
 */
export function observeTransport(request, onCall, allowed = () => true) {
  const calls = [];
  const writes = [];
  const wrapped = async (input, init = {}) => {
    const url = new URL(input);
    const method = (init.method ?? "GET").toUpperCase();
    const call = {
      method,
      host: url.hostname,
      path: url.pathname,
      prefix: url.searchParams.get("prefix"),
      versions: url.searchParams.get("versions") === "true",
      media: url.searchParams.get("alt") === "media",
    };
    calls.push(call);
    if (!isPreviewMetadataRead(call) || !allowed(call)) {
      writes.push({ method, host: url.hostname, path: url.pathname });
    }
    if (onCall) {
      const override = await onCall(call);
      if (override !== undefined) return override;
    }
    return request(input, init);
  };
  return { request: wrapped, calls, writes };
}

// Installed probes and validation observe the same PR, session and metadata
// reads. Each review gets a separate copy of the input and the same counters.
export function observeInstalledReview(source, { bindingJournalToken, onCall, onProbe }) {
  const transport = observeTransport(source.request, onCall);
  const calls = { pull: 0, sessions: 0, requests: 0, probes: 0 };

  const readPr = (...args) => {
    calls.pull += 1;
    return source.readPr(...args);
  };
  const connectCoordinator = (...args) => {
    calls.sessions += 1;
    return source.connectCoordinator(...args);
  };
  const request = (url, init) => {
    calls.requests += 1;
    return transport.request(url, init);
  };
  const sendFrontend = async (url, init) => {
    calls.probes += 1;
    const response = await source.sendFrontend(url, init);
    return onProbe ? onProbe(response, url, init) : response;
  };

  const readersForReview = () => {
    const readers = readerInput(source, { readPr, connectCoordinator, request });
    if (
      bindingJournalToken !== undefined &&
      !Object.hasOwn(readers, "bindingJournalToken")
    ) {
      readers.bindingJournalToken = bindingJournalToken;
    }
    return { ...readers, sendFrontend };
  };

  return { readers: readersForReview, calls, transport };
}

const closureReaderFields = Object.freeze([
  "env",
  "credentials",
  "workflowId",
  "neonProjectId",
  "request",
  "connectCoordinator",
  "approvalAccessToken",
  "sandboxAccessToken",
  "receiptAccessToken",
]);

const closureCredentialKeys = Object.freeze(["GH_TOKEN", "NEON_API_KEY"]);

/**
 * Pick only the strict reader fields `planPreviewClosure` accepts, cloning
 * `env` and only the GitHub/Neon credentials so tests can vary fields without
 * mutating shared fixtures or passing unused/writer credentials.
 */
export function closureReaderInput(source, overrides = {}) {
  const picked = {};
  for (const field of closureReaderFields) {
    if (field === "env") {
      picked.env = structuredClone(source.env);
    } else if (field === "credentials") {
      picked.credentials = Object.fromEntries(
        closureCredentialKeys.map((key) => [key, source.credentials[key]])
      );
    } else {
      picked[field] = source[field];
    }
  }
  return { ...picked, ...overrides };
}

// Admission and drain are the last two reviews while the PR is open.
export function openShutdownReaderInput(source, overrides = {}) {
  const picked = {
    credentials: Object.fromEntries(previewProviderCredentialKeys.map(key => [key, source.credentials[key]])),
  };
  for (const field of ["changeAccessToken", "progressAccessToken", "bindingJournalToken"]) {
    if (Object.hasOwn(source, field)) picked[field] = source[field];
  }
  return closureReaderInput(source, { ...picked, ...overrides });
}

// Closure has no Vercel reader. Treat even its usual metadata as unexpected.
export function observeClosureTransport(request, onCall) {
  return observeTransport(request, onCall, call => call.host !== "api.vercel.com");
}
