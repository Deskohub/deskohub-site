import { previewCallbackOriginFingerprint, previewEnvironmentLabels } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { deployed, desiredFor, digest, parent, roles as allRoles, sha } from "./cloud-run.test-utils.mjs";

// A synthetic Cloud Run region for successive pushes of one PR. Every value
// is a stub; nothing here reaches Google.
const servicesPath = `/v2/${parent}/services`;
const revisionsPath = `/v2/${parent}/services/-/revisions`;
export const moveOrder = ["tasks-worker", "scheduler-worker", "api"];

/** One verified head of PR `pr`; each `char` gives a distinct SHA, image and deployment. */
export const headOf = (char, overrides = {}) => ({
  head_sha: sha(char),
  deployment_id: `dpl_head${char}`,
  image_digest: digest(char),
  database_branch_id: "br-preview-branch",
  writer_endpoint: "e".repeat(64),
  callback_origin_digest: previewCallbackOriginFingerprint(`https://workspace-${char}.vercel.app`),
  ...overrides,
});

const env = (container, name) => container.env.find((item) => item.name === name);

/** The full revision body `role` of PR `pr` was deployed with at `head`. */
export const revisionAt = (pr, role, head) => {
  const { revision } = deployed(desiredFor(pr, head.head_sha), role, {
    digest: head.image_digest,
    deployment: head.deployment_id,
    callbackOriginDigest: head.callback_origin_digest,
  });
  const [container] = revision.containers;
  env(container, "WORKSPACE_PREVIEW_NEON_BRANCH_ID").value = head.database_branch_id;
  env(container, "WORKSPACE_PREVIEW_DATABASE_ENDPOINT").value = head.writer_endpoint;
  env(container, "DATABASE_URL").valueSource.secretKeyRef.version = "1";
  return revision;
};

const listed = ({ name, labels }) => ({ name, labels: structuredClone(labels) });

/**
 * What a rollout of PR `pr` leaves in the region: the surviving roles'
 * services, a revision per historical head and, for moved roles, at the
 * incoming head. Returns list items and full revision bodies by name.
 */
export const rolloutResources = ({ pr = 1, history, incoming, through = null, roles = allRoles }) => {
  const moved = through === null ? [] : moveOrder.slice(0, moveOrder.indexOf(through) + 1);
  const services = [];
  const revisions = [];
  for (const role of roles) {
    const heads = moved.includes(role) ? [...history, incoming] : history;
    const current = heads.at(-1);
    const { service } = deployed(desiredFor(pr, current.head_sha), role);
    services.push(listed(service));
    for (const head of heads) revisions.push(revisionAt(pr, role, head));
  }
  return { services, revisions };
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/**
 * Serves both regional lists in pages of `pageSize` and each revision by
 * name, recording every request. `failures[path]` replaces a response.
 */
export const region = ({ services = [], revisions = [], pageSize = 2, failures = {} } = {}) => {
  const lists = {
    services: services.map(listed),
    revisions: revisions.map(listed),
  };
  const bodies = new Map(revisions.map((revision) => [revision.name, revision]));
  const calls = [];
  const request = async (input, init = {}) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    if (url.origin !== "https://run.googleapis.com") return json({ error: { code: 400 } }, 400);
    const failure = failures[url.pathname];
    if (failure) return failure();
    const collection =
      url.pathname === servicesPath ? "services" : url.pathname === revisionsPath ? "revisions" : undefined;
    if (collection) {
      const items = lists[collection];
      const start = Number(url.searchParams.get("pageToken") ?? 0);
      const page = items.slice(start, start + pageSize);
      const next = start + pageSize < items.length ? String(start + pageSize) : undefined;
      return json({ ...(page.length ? { [collection]: page } : {}), ...(next ? { nextPageToken: next } : {}) });
    }
    const name = decodeURIComponent(url.pathname.replace(/^\/v2\//, ""));
    if (url.search !== "" || !bodies.has(name)) {
      return json({ error: { code: 404, status: "NOT_FOUND" } }, 404);
    }
    return json(bodies.get(name));
  };
  const reads = () =>
    calls
      .map(({ url }) => url.pathname)
      .filter((path) => path !== servicesPath && path !== revisionsPath)
      .map((path) => path.replace(/^.*\/revisions\//, ""))
      .sort();
  return { request, calls, reads, lists, bodies };
};

export const commitLabel = previewEnvironmentLabels.commit;
export { servicesPath, revisionsPath };
