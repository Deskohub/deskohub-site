// Fixed sandbox list endpoints. Never follow a provider-supplied URL or
// request full service definitions, secret versions or account keys.
import { previewSandboxProject as project } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { accessTokenPattern, fail, isObject, isString, parseJson, readBounded } from "./inventory-evidence.mjs";

const services = `https://run.googleapis.com/v2/projects/${project}/locations/europe-west1/services`;
const endpoints = {
  accounts: [`https://iam.googleapis.com/v1/projects/${project}/serviceAccounts`, "name,email,projectId"],
  secrets: [`https://secretmanager.googleapis.com/v1/projects/${project}/secrets`, "name"],
  services: [services, "name,labels"],
  revisions: [services + "/-/revisions", "name,labels"],
};

function allowed(url, collection, fields) {
  if (!isString(collection) || !Object.hasOwn(endpoints, collection)) return false;
  const [endpoint, mask] = endpoints[collection];
  return url === endpoint && fields === mask;
}

// Consumers must exhaust the iterator before reporting absence. An empty
// protobuf response can omit its repeated field. Reject unknown envelope
// keys so a provider error cannot masquerade as an empty collection.
export async function* sandboxMetadata({ request, accessToken, url, collection, fields }) {
  if (typeof request !== "function" || !isString(accessToken) || !accessTokenPattern.test(accessToken) ||
      !allowed(url, collection, fields)) fail("metadata-config-invalid");
  const query = new URLSearchParams({ pageSize: "100", fields: `${collection}(${fields}),nextPageToken` });
  const seen = new Set();
  for (let page = 0; page < 50; page++) {
    let response;
    try {
      response = await request(`${url}?${query}`, {
        method: "GET",
        redirect: "error",
        headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      fail("metadata-unavailable");
    }
    if (!(response instanceof Response) || response.redirected || response.status !== 200) {
      await response?.body?.cancel?.().catch(() => {});
      fail("metadata-unavailable");
    }
    const body = parseJson(await readBounded(response, 1024 * 1024, "metadata-unavailable"), "metadata-invalid");
    if (!isObject(body) || Object.keys(body).some((key) => key !== collection && key !== "nextPageToken")) {
      fail("metadata-invalid");
    }
    const items = body[collection] === undefined ? [] : body[collection];
    if (!Array.isArray(items) || items.length > 100 || !items.every(isObject)) fail("metadata-invalid");
    yield* items;
    const token = body.nextPageToken;
    if (token === undefined || token === "") return;
    if (!isString(token) || !/^[!-~]{1,2048}$/.test(token) || seen.has(token)) fail("metadata-invalid");
    seen.add(token);
    query.set("pageToken", token);
  }
  fail("metadata-incomplete");
}
