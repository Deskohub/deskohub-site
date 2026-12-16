// Bounded JSON reads for Google resource inventory and IAM policy lookups.
import { fail, isObject, parseJson, readBounded } from "./inventory-evidence.mjs";

const maxBodyBytes = 1024 * 1024;
const requestTimeoutMs = 15_000;

export const readProviderJson = async (request, accessToken, url, { method = "GET", body, reason, maxBytes = maxBodyBytes }) => {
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
    (response.status >= 300 && response.status < 400)
  ) {
    await response?.body?.cancel?.().catch(() => {});
    return fail(reason);
  }
  try {
    const bytes = await readBounded(response, Math.min(maxBytes, maxBodyBytes), reason);
    return { status: response.status, body: parseJson(bytes, reason) };
  } catch {
    return fail(reason);
  }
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
