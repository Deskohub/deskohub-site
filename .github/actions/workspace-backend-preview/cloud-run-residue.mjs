// Read-only Cloud Run residue check for a closed PR's preview environment.
//
// `observeCloudRunResidue` reports whether any Cloud Run service or revision
// of one PR's environment still exists in the fixed sandbox project and
// region. It only lists metadata (`name` and `labels`) through the shared
// sandbox metadata reader. It never deletes anything and never claims a
// resource for the PR. Its answer is no proof that teardown is complete.
//
// The services list covers every active service in the region. For
// revisions the provider contract (Cloud Run v2 ListRevisions,
// `parent=.../services/-`) lists all revisions across services in the
// region, so revision absence comes from that list and not from the service
// list. Neither list includes deleted resources (`showDeleted` is not sent).
//
// Per collection the result is:
// - `absent` when the whole list reads cleanly and no item is the PR's or
//   claims to be;
// - `present` when an item carries the PR's name prefix and exactly the PR's
//   ownership labels;
// - `unknown` when the list cannot be read or validated, or any item looks
//   like the PR's by name or labels but not both. Doubt wins over `present`.
// Other PRs' resources and non-preview resources are ignored. No name,
// label, payload or provider message leaves this module.
import {
  previewEnvironmentLabels,
  previewSandboxProject,
  previewSandboxProjectNumber,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { accessTokenPattern, isObject } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import { sandboxMetadata } from "./sandbox-metadata.mjs";

const region = "europe-west1";
const location = `projects/${previewSandboxProject}/locations/${region}`;
const servicesUrl = `https://run.googleapis.com/v2/${location}/services`;
const revisionsUrl = `https://run.googleapis.com/v2/${location}/services/-/revisions`;
const fields = "name,labels";

// Cloud Run resource IDs: lowercase DNS labels of at most 63 characters.
const resourceId = "[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?";
const scope = `projects/(?:${previewSandboxProject}|${previewSandboxProjectNumber})/locations/${region}`;
const servicePattern = new RegExp(`^${scope}/services/(${resourceId})$`);
const revisionPattern = new RegExp(`^${scope}/services/(${resourceId})/revisions/(${resourceId})$`);

/** Labels are absent or a map of strings; anything else is malformed. */
const validLabels = (labels) =>
  labels === undefined ||
  (isObject(labels) && Object.values(labels).every((value) => typeof value === "string"));

/**
 * How one item relates to the PR: `owned` with the PR's name prefix and its
 * exact ownership labels, `conflicting` with only one of them or with
 * labels that disagree, `unrelated` otherwise.
 */
const classify = (ids, labels, desired) => {
  const prefix = `${desired.environment_id}-`;
  const named = ids.some((id) => id.startsWith(prefix));
  const own = desired.resources.labels;
  const environment = previewEnvironmentLabels.environment;
  const repository = previewEnvironmentLabels.repository;
  const pr = previewEnvironmentLabels.pr;
  const carried = labels ?? {};
  const claims =
    carried[environment] === own[environment] ||
    (carried[repository] === own[repository] && carried[pr] === own[pr]);
  const owned = Object.entries(own).every(([key, value]) => carried[key] === value);
  if (named && owned) return "owned";
  return named || claims ? "conflicting" : "unrelated";
};

/** The item's IDs, or undefined when it is not a resource of the region. */
const idsOf = {
  services: (name) => {
    const match = typeof name === "string" ? servicePattern.exec(name) : null;
    return match ? [match[1]] : undefined;
  },
  revisions: (name) => {
    const match = typeof name === "string" ? revisionPattern.exec(name) : null;
    return match ? [match[1], match[2]] : undefined;
  },
};

const observeCollection = async ({ collection, url, desired, accessToken, request }) => {
  try {
    const seen = new Set();
    let state = "absent";
    for await (const item of sandboxMetadata({ request, accessToken, url, collection, fields })) {
      if (!isObject(item)) return "unknown";
      const ids = idsOf[collection](item.name);
      // A project number and ID spell the same resource: compare by IDs.
      const key = ids?.join("/");
      if (!ids || seen.has(key) || !validLabels(item.labels)) return "unknown";
      seen.add(key);
      const relation = classify(ids, item.labels, desired);
      if (relation === "conflicting") return "unknown";
      if (relation === "owned") state = "present";
    }
    return state;
  } catch {
    return "unknown";
  }
};

/**
 * Lists the sandbox region's Cloud Run services and revisions and reports
 * whether the PR's environment left any behind. Never throws.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   accessToken: string,
 *   request: typeof fetch,
 * }} options
 * @returns {Promise<{ services: "absent" | "present" | "unknown", revisions: "absent" | "present" | "unknown" }>}
 */
export const observeCloudRunResidue = async ({ desired, accessToken, request }) => {
  const canonical = canonicalDesired(desired);
  if (
    !canonical ||
    canonical.resources.project !== previewSandboxProject ||
    canonical.resources.region !== region ||
    typeof accessToken !== "string" ||
    !accessTokenPattern.test(accessToken) ||
    typeof request !== "function"
  ) {
    return { services: "unknown", revisions: "unknown" };
  }
  const read = { desired: canonical, accessToken, request };
  const [services, revisions] = await Promise.all([
    observeCollection({ ...read, collection: "services", url: servicesUrl }),
    observeCollection({ ...read, collection: "revisions", url: revisionsUrl }),
  ]);
  return { services, revisions };
};
