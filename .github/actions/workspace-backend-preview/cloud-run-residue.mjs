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
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { accessTokenPattern, isObject } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import { previewServiceRoles } from "./cloud-run-inventory.mjs";
import { regionalRunResources, sandboxRunRegion } from "./cloud-run-resources.mjs";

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

const observeCollection = async ({ collection, desired, accessToken, request }, expected) => {
  try {
    let state = "absent";
    for await (const { item, ids } of regionalRunResources({ request, accessToken, collection })) {
      if (!validLabels(item.labels)) return "unknown";
      const relation = classify(ids, item.labels, desired);
      if (relation === "conflicting") return "unknown";
      if (relation === "owned") {
        // An expected item may also pin the commit its labels must name.
        const key = ids.join("/");
        if (expected && (!expected.has(key) ||
            (expected.get(key) !== undefined && item.labels[previewEnvironmentLabels.commit] !== expected.get(key)))) {
          return "unknown";
        }
        expected?.delete(key);
        state = "present";
      }
    }
    return expected?.size ? "unknown" : state;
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
    canonical.resources.region !== sandboxRunRegion ||
    typeof accessToken !== "string" ||
    !accessTokenPattern.test(accessToken) ||
    typeof request !== "function"
  ) {
    return { services: "unknown", revisions: "unknown" };
  }
  const read = { desired: canonical, accessToken, request };
  const [services, revisions] = await Promise.all([
    observeCollection({ ...read, collection: "services" }),
    observeCollection({ ...read, collection: "revisions" }),
  ]);
  return { services, revisions };
};

// The first rollout has no predecessor. Require the exact service set
// and only its current revisions, including over all regional result pages.
export const verifyFirstRunResources = (options) => verifyRunResources(options, previewServiceRoles);

/**
 * Whether the region holds exactly the PR's services of `roles` and only
 * their current revisions at the desired head, over every page of both
 * regional lists, and nothing else of the PR or claiming to be. With no
 * roles, the PR must have no service and no revision left. False on any
 * doubt. Never throws.
 * @param {{ desired: object, accessToken: string, request: typeof fetch }} options
 * @param {readonly string[]} roles
 */
export const verifyRunResources = async ({ desired, accessToken, request }, roles) => {
  try {
    const canonical = canonicalDesired(desired);
    if (!canonical || typeof request !== "function" || !Array.isArray(roles) ||
        typeof accessToken !== "string" || !accessTokenPattern.test(accessToken)) return false;
    const { services } = canonical.resources;
    if (!roles.every((role) => typeof role === "string" && Object.hasOwn(services, role)) ||
        new Set(roles).size !== roles.length) return false;
    const names = roles.map((role) => services[role]);
    return await holdsExactRunResources({ desired: canonical, request, accessToken }, {
      services: new Map(names.map((id) => [id, undefined])),
      revisions: new Map(names.map((id) => [`${id}/${id}-${canonical.version.revision_tag}`, undefined])),
    });
  } catch {
    return false;
  }
};

/**
 * Whether both regional lists, over every page, hold exactly the expected
 * items of the PR and nothing else of it or claiming to be. Keys are
 * `<service>` and `<service>/<revision>`; a defined value is the commit the
 * item's labels must name. An empty map expects none. Throws or returns
 * false on any doubt. The caller passes a canonical `desired` and a
 * validated token and transport; both maps are consumed.
 * @param {{ desired: object, accessToken: string, request: typeof fetch }} read
 * @param {{ services: Map<string, string | undefined>, revisions: Map<string, string | undefined> }} expected
 */
export const holdsExactRunResources = async (read, { services, revisions }) => {
  const wanted = [services, revisions].map((items) => (items.size ? "present" : "absent"));
  const results = await Promise.all([
    observeCollection({ ...read, collection: "services" }, services),
    observeCollection({ ...read, collection: "revisions" }, revisions),
  ]);
  return results.every((value, index) => value === wanted[index]);
};
