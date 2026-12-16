// Read-only check for Cloud Run references to one PR's preview images.
//
// `observeRunImageReferences` lists the image of every container, sidecars
// included, of every Cloud Run service and revision in the fixed sandbox
// region, reading all pages of both collections through `sandboxMetadata`.
// It reports whether any of them names one of the PR's images in the preview
// repository: `<repository>@sha256:<digest>` for a digest in `tags`, or
// `<repository>:<tag>` for a tag in `tags`. Services and revisions of other
// PRs count too: a sibling may run the same image.
//
// The answer is one of:
// - `present` when the complete listings hold such a reference;
// - `absent` when they hold none;
// - `unknown` when a listing cannot be read or validated, an item is
//   malformed or listed twice, or any image names the preview repository in
//   a form this module cannot match exactly. Doubt wins over `present`.
// Tags of this repository that are not in `tags`, and images of any other
// repository, are ignored: `absent` claims nothing about them. No name,
// image or provider message leaves this module.
import {
  previewEnvironmentImageRepository,
  previewSandboxProject,
  previewSandboxProjectNumber,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { regionalRunResources } from "./cloud-run-resources.mjs";
import { accessTokenPattern, digestPattern, imageTagPattern, hasExactKeys, isObject } from "./inventory-evidence.mjs";
import { registryEnvironment } from "./registry-policy.mjs";

// Spellings that may resolve to the preview repository. Registry hosts are
// case-insensitive, and a project number may stand in for the project ID.
const repositoryAliases = [
  previewEnvironmentImageRepository,
  previewEnvironmentImageRepository.replace(`/${previewSandboxProject}/`, `/${previewSandboxProjectNumber}/`),
].map((alias) => alias.toLowerCase());

const unknownReference = Symbol("unknown");

/**
 * How one container image relates to the preview repository: the
 * `{ digest }` or `{ tag }` it names there, undefined for another
 * repository, or `unknownReference` when it names the repository in any
 * other way (no tag, both tag and digest, another case or project spelling,
 * a malformed suffix).
 */
const referenceOf = (image) => {
  if (typeof image !== "string" || image.length === 0 || /[^A-Za-z0-9._:@/-]|\/\//.test(image)) return unknownReference;
  const lower = image.toLowerCase().replace(/^([^/]+):443\//, "$1/");
  const alias = repositoryAliases.find(
    (candidate) => lower === candidate || lower.startsWith(`${candidate}:`) || lower.startsWith(`${candidate}@`),
  );
  if (alias === undefined) return undefined;
  if (!image.startsWith(previewEnvironmentImageRepository)) return unknownReference;
  const suffix = image.slice(previewEnvironmentImageRepository.length);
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

/** The PR's `{ tag, digest }` list as lookup sets, or undefined. */
const readTags = (tags, environmentId) => {
  if (!Array.isArray(tags) || tags.length === 0) return undefined;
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

const observeCollection = async ({ collection, accessToken, request, owned }) => {
  try {
    let state = "absent";
    for await (const { item } of regionalRunResources({ collection, images: true, request, accessToken })) {
      const containers = containersOf[collection](item);
      if (!validContainers(containers)) return "unknown";
      for (const { image } of containers) {
        const reference = referenceOf(image);
        if (reference === unknownReference) return "unknown";
        if (
          (reference?.digest !== undefined && owned.digests.has(reference.digest)) ||
          (reference?.tag !== undefined && owned.names.has(reference.tag))
        ) {
          state = "present";
        }
      }
    }
    return state;
  } catch {
    return "unknown";
  }
};

/**
 * Reports whether any Cloud Run service or revision in the sandbox region
 * runs one of the PR's tagged images. Never throws. Has no default
 * transport: the caller passes `request`.
 * @param {{
 *   desired: unknown,
 *   accessToken: unknown,
 *   request: unknown,
 *   tags: unknown,
 * }} input `tags` is the nonempty `{ tag, digest }` list `observeImageTags`
 *   reported present for the same `desired`.
 * @returns {Promise<"present" | "absent" | "unknown">}
 */
export const observeRunImageReferences = async (input) => {
  try {
    const { desired, accessToken, request, tags } = input ?? {};
    const environmentId = registryEnvironment(desired);
    if (!environmentId) return "unknown";
    if (typeof accessToken !== "string" || !accessTokenPattern.test(accessToken)) return "unknown";
    if (typeof request !== "function") return "unknown";
    const owned = readTags(tags, environmentId);
    if (!owned) return "unknown";
    const read = { accessToken, request, owned };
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
