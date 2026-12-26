// Bounded JSON reads for Google resource inventory and IAM policy lookups.
import { fail, isEmptyRecord, isObject, parseJson, readBounded } from "./inventory-evidence.mjs";

const maxBodyBytes = 1024 * 1024;
const requestTimeoutMs = 15_000;

const readProvider = async (request, accessToken, url, { method = "GET", body, reason, maxBytes = maxBodyBytes, mediaGeneration }) => {
  let response;
  try {
    response = await request(url, {
      method,
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`,
        "User-Agent": "Deskohub-Workspace-Preview-Inventory",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
  } catch {
    return fail(reason);
  }
  if (
    !(response instanceof Response) ||
    response.redirected ||
    (mediaGeneration !== undefined && response.status === 200 && (
      (response.url !== "" && response.url !== url) ||
      response.headers.get("x-goog-generation") !== mediaGeneration ||
      (response.headers.get("content-encoding") ?? "identity") !== "identity"
    )) ||
    (response.status >= 300 && response.status < 400)
  ) {
    await response?.body?.cancel?.().catch(() => {});
    return fail(reason);
  }
  try {
    const bytes = await readBounded(response, Math.min(maxBytes, maxBodyBytes), reason);
    return { status: response.status, bytes };
  } catch {
    return fail(reason);
  }
};

export const readProviderJson = async (request, accessToken, url, options) => {
  const { status, bytes } = await readProvider(request, accessToken, url, options);
  return { status, body: parseJson(bytes, options.reason) };
};

// Only the API for which an empty response is expected uses this read.
// A body, when present, must still be exactly an empty JSON object.
export const deleteExpectingEmpty = async (request, accessToken, url, reason) => {
  const { status, bytes } = await readProvider(request, accessToken, url, { method: "DELETE", reason, maxBytes: 1024 });
  return status === 200 && (bytes.byteLength === 0 || isEmptyRecord(parseJson(bytes, reason)));
};

/** A 200 JSON object, or `undefined` for Google's own NOT_FOUND only. */
export const readResource = async (request, accessToken, url, options) => {
  const { status, body } = await readProviderJson(request, accessToken, url, options);
  if (status === 404) {
    return body?.error?.code === 404 && body?.error?.status === "NOT_FOUND"
      ? undefined
      : fail(options.reason);
  }
  if (status !== 200 || !isObject(body)) return fail(options.reason);
  return body;
};
