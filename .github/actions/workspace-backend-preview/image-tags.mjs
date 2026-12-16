// Read-only image evidence for one PR's own sandbox image repository.
//
// Each requested preview has its own immutable repository, derived from the
// canonical desired environment (`previewImageRegistry`), so every image and
// tag in it must belong to that PR. A valid tag is a canonical head tag:
// `<environment ID>-<40 lowercase hex head SHA>`. Anything else in the
// repository, including another PR's tag at the same head, is unknown.
//
// `observeImageTags` lists every tag of the repository's `backend` package
// through the Artifact Registry v1 `packages.tags.list` collection.
// `observeRepositoryImages` lists every Docker image of the whole repository
// through `dockerImages.list` and cross-checks it against that tags listing.
//
// Both read all pages. Every failure, including a 404, a partial listing, a
// duplicate or any malformed or foreign name, is `unknown` with a fixed
// reason; no provider text, URL or credential reaches the evidence.
import {
  absent,
  accessTokenPattern,
  fail,
  hasExactKeys,
  hasStringFields,
  isObject,
  present,
  Unknown,
  unknown,
} from "./inventory-evidence.mjs";
import { desiredImageRegistry, sandboxMetadata } from "./sandbox-metadata.mjs";

const headShaPattern = /^[0-9a-f]{40}$/;
// Docker versions are manifest digests: `sha256:<hex>`. The installed API
// schema allows the colon in a name, but tolerate its percent-encoded form.
const digestSuffixPattern = /^sha256(?::|%3[Aa])([0-9a-f]{64})$/;

/** Whether `tag` is this environment's tag for one exact head. */
const isHeadTag = (environmentId, tag) =>
  typeof tag === "string" &&
  tag.startsWith(`${environmentId}-`) &&
  headShaPattern.test(tag.slice(environmentId.length + 1));

/** The registry and environment of a canonical input, or a fixed failure. */
const readInput = (input, unreadable) => {
  const { desired, accessToken, request } = input ?? {};
  const registry = desiredImageRegistry(desired);
  if (!registry) return { failure: unknown("desired-invalid") };
  if (typeof accessToken !== "string" || !accessTokenPattern.test(accessToken)) {
    return { failure: unknown("credentials-invalid") };
  }
  if (typeof request !== "function") return { failure: unknown(unreadable) };
  return { registry, environmentId: desired.environment_id, desired, accessToken, request };
};

/** The `sha256:<hex>` digest after `prefix`, or a fixed failure. */
const digestAfter = (value, prefix, reason) => {
  const match = typeof value === "string" && value.startsWith(prefix)
    ? digestSuffixPattern.exec(value.slice(prefix.length))
    : null;
  if (!match) fail(reason);
  return `sha256:${match[1]}`;
};

/**
 * Every tag of the PR's backend package as a Map of tag to digest. Fails
 * unless each is a unique canonical head tag of this environment.
 */
const readTags = async ({ registry, environmentId, desired, accessToken, request }) => {
  const tagPrefix = `${registry.packageName}/tags/`;
  const versionPrefix = `${registry.packageName}/versions/`;
  const tags = new Map();
  for await (const item of sandboxMetadata({ collection: "tags", desired, accessToken, request })) {
    if (!hasStringFields(item, ["name", "version"])) fail("tag-malformed");
    const tag = item.name.startsWith(tagPrefix) ? item.name.slice(tagPrefix.length) : undefined;
    if (!isHeadTag(environmentId, tag)) fail("tag-malformed");
    const digest = digestAfter(item.version, versionPrefix, "tag-malformed");
    if (tags.has(tag)) fail("tag-duplicate");
    tags.set(tag, digest);
  }
  return tags;
};

const evidenceOf = (tags) => {
  if (tags.size === 0) return absent();
  const sorted = [...tags].map(([tag, digest]) => ({ tag, digest }));
  sorted.sort((a, b) => (a.tag < b.tag ? -1 : 1));
  // The repository holds this PR's images alone, so no other owner's tag
  // can point at one of its digests.
  return present({ tags: sorted, sharedDigest: false });
};

/**
 * Observes the tags of one PR's images across all of its heads. Resolves to
 * Evidence and never throws:
 * - `present` with `{ tags: [{ tag, digest }], sharedDigest: false }`, sorted
 *   by tag, when the complete listing holds at least one tag;
 * - `absent` when the complete listing holds none;
 * - `unknown` with a fixed reason otherwise, including for any tag that is
 *   not a canonical head tag of this PR.
 * Has no default transport: the caller passes `request`.
 * @param {{ desired: unknown, accessToken: unknown, request: unknown }} input
 */
export const observeImageTags = async (input) => {
  try {
    const scope = readInput(input, "tags-unreadable");
    if (scope.failure) return scope.failure;
    return evidenceOf(await readTags(scope));
  } catch (error) {
    return unknown(error instanceof Unknown ? error.reason : "tags-unreadable");
  }
};

/**
 * Observes every image of one PR's whole repository. Resolves to Evidence of
 * the same shape as `observeImageTags` and never throws:
 * - `present` when the complete `dockerImages` listing holds only `backend`
 *   images, each with exactly one canonical head tag of this PR, and the
 *   complete tags listing holds exactly those tags at those digests;
 * - `absent` when the complete `dockerImages` listing is empty. The backend
 *   package need not exist; the caller checks the repository itself;
 * - `unknown` with a fixed reason otherwise, including untagged images,
 *   other packages, duplicates and any disagreement between the listings.
 * Has no default transport: the caller passes `request`.
 * @param {{ desired: unknown, accessToken: unknown, request: unknown }} input
 */
export const observeRepositoryImages = async (input) => {
  try {
    const scope = readInput(input, "images-unreadable");
    if (scope.failure) return scope.failure;
    const { registry, environmentId, desired, accessToken, request } = scope;
    const namePrefix = `${registry.name}/dockerImages/backend@`;
    const uriPrefix = `${registry.image}@`;
    const images = new Map();
    const digests = new Set();
    for await (const item of sandboxMetadata({ collection: "dockerImages", desired, accessToken, request })) {
      if (!isObject(item) || !hasExactKeys(item, ["name", "uri", "tags"])) fail("image-malformed");
      const { name, uri, tags } = item;
      const digest = digestAfter(name, namePrefix, "image-malformed");
      if (uri !== `${uriPrefix}${digest}`) fail("image-malformed");
      if (!Array.isArray(tags) || tags.length !== 1 || !isHeadTag(environmentId, tags[0])) {
        fail("image-malformed");
      }
      if (digests.has(digest) || images.has(tags[0])) fail("image-duplicate");
      digests.add(digest);
      images.set(tags[0], digest);
    }
    if (images.size === 0) return absent();
    const tags = await readTags(scope);
    if (tags.size !== images.size || [...images].some(([tag, digest]) => tags.get(tag) !== digest)) {
      return unknown("images-mismatched");
    }
    return evidenceOf(images);
  } catch (error) {
    return unknown(error instanceof Unknown ? error.reason : "images-unreadable");
  }
};
