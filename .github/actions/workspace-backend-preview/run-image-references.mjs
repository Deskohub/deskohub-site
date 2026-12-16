// Read-only check for Cloud Run references to one PR's image repository.
//
// `observeRunImageReferences` lists the image of every container, sidecars
// included, of every Cloud Run service and revision in the fixed sandbox
// region, reading all pages of both collections through `sandboxMetadata`.
// Each PR owns a whole Artifact Registry repository, retired as one, so any
// reference to any package, tag or digest in it matters. The only exact
// forms are `<image>@sha256:<digest>` and `<image>:<tag>` for the PR's
// backend image, spelled exactly as `previewImageRegistry` names it, with a
// digest or tag in `tags`. Services and revisions of other PRs count too.
//
// The answer is one of:
// - `present` when the complete listings hold an exact reference;
// - `absent` when no image names the PR's repository at all;
// - `unknown` when a listing cannot be read or validated, an item is
//   malformed or listed twice, or any image names the PR's repository in any
//   other way: another package, an unlisted tag or digest, a project number,
//   another case or host spelling, a URL, or the repository ID in any other
//   position. Doubt wins over `present`.
// Images of other repositories, a sibling PR's included, are ignored even
// when they share a digest. No name, image or provider message leaves this
// module.
import { previewImageRegistry } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { regionalRunResources } from "./cloud-run-resources.mjs";
import { accessTokenPattern, digestPattern, imageTagPattern, hasExactKeys, isObject } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";

const unknownReference = Symbol("unknown");

/**
 * The PR's registry when `desired` is canonical, or undefined. A canonical
 * `desired` already names that registry's image as its repository.
 */
const registryOf = (desired) => {
  const canonical = canonicalDesired(desired);
  return canonical && { ...previewImageRegistry(canonical.environment_id), environmentId: canonical.environment_id };
};

/**
 * How one container image relates to the PR's repository: the `{ digest }`
 * or `{ tag }` it names on the backend image, undefined when it never names
 * the repository, or `unknownReference` when it may name it in any other
 * way. A name may reach the repository only through a path component equal
 * to its ID, whatever the host, project or case spelling around it, so any
 * such component that is not the exact canonical form is doubt.
 */
const referenceOf = (image, registry) => {
  if (typeof image !== "string" || image.length === 0 || /[^A-Za-z0-9._:@/-]|\/\//.test(image)) return unknownReference;
  const touches = image.toLowerCase().split(/[/:@]/).includes(registry.id);
  if (!touches) return undefined;
  if (!image.startsWith(registry.image)) return unknownReference;
  const suffix = image.slice(registry.image.length);
  const value = suffix.slice(1);
  if (suffix.startsWith("@") && digestPattern.test(value)) return { digest: value };
  if (suffix.startsWith(":") && imageTagPattern.test(value)) return { tag: value };
  return unknownReference;
};

/** The item's container list, or undefined when the item is malformed. */
const containersOf = {
  services: (item) =>
    hasExactKeys(item, ["name", "template"]) &&
    isObject(item.template) &&
    hasExactKeys(item.template, ["containers"])
      ? item.template.containers
      : undefined,
  revisions: (item) => (hasExactKeys(item, ["name", "containers"]) ? item.containers : undefined),
};

const validContainers = (containers) =>
  Array.isArray(containers) &&
  containers.length > 0 &&
  containers.every((container) => isObject(container) && hasExactKeys(container, ["image"]));

/**
 * The PR's `{ tag, digest }` list as lookup sets, or undefined. An empty
 * list is valid: any reference to the repository is then doubt.
 */
const readTags = (tags, environmentId) => {
  if (!Array.isArray(tags)) return undefined;
  const prefix = `${environmentId}-`;
  const names = new Set();
  const digests = new Set();
  for (const entry of tags) {
    if (
      !isObject(entry) ||
      !hasExactKeys(entry, ["tag", "digest"]) ||
      typeof entry.tag !== "string" ||
      typeof entry.digest !== "string" ||
      !imageTagPattern.test(entry.tag) ||
      !entry.tag.startsWith(prefix) ||
      !digestPattern.test(entry.digest) ||
      names.has(entry.tag)
    ) {
      return undefined;
    }
    names.add(entry.tag);
    digests.add(entry.digest);
  }
  return { names, digests };
};

const observeCollection = async ({ collection, accessToken, request, registry, owned }) => {
  try {
    let state = "absent";
    for await (const { item } of regionalRunResources({ collection, images: true, request, accessToken })) {
      const containers = containersOf[collection](item);
      if (!validContainers(containers)) return "unknown";
      for (const { image } of containers) {
        const reference = referenceOf(image, registry);
        if (reference === undefined) continue;
        const known =
          reference !== unknownReference &&
          (reference.digest !== undefined ? owned.digests.has(reference.digest) : owned.names.has(reference.tag));
        if (!known) return "unknown";
        state = "present";
      }
    }
    return state;
  } catch {
    return "unknown";
  }
};

/**
 * Reports whether any Cloud Run service or revision in the sandbox region
 * references the PR's image repository. Never throws. Has no default
 * transport: the caller passes `request`.
 * @param {{
 *   desired: unknown,
 *   accessToken: unknown,
 *   request: unknown,
 *   tags: unknown,
 * }} input `tags` is the `{ tag, digest }` list, possibly empty,
 *   `observeImageTags` reported present for the same `desired`.
 * @returns {Promise<"present" | "absent" | "unknown">}
 */
export const observeRunImageReferences = async (input) => {
  try {
    const { desired, accessToken, request, tags } = input ?? {};
    const registry = registryOf(desired);
    if (!registry) return "unknown";
    if (typeof accessToken !== "string" || !accessTokenPattern.test(accessToken)) return "unknown";
    if (typeof request !== "function") return "unknown";
    const owned = readTags(tags, registry.environmentId);
    if (!owned) return "unknown";
    const read = { accessToken, request, registry, owned };
    const states = await Promise.all([
      observeCollection({ ...read, collection: "services" }),
      observeCollection({ ...read, collection: "revisions" }),
    ]);
    if (states.includes("unknown")) return "unknown";
    return states.includes("present") ? "present" : "absent";
  } catch {
    return "unknown";
  }
};
