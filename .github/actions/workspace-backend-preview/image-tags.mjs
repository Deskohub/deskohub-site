// Read-only tag evidence for one PR's images in the sandbox preview repository.
//
// `observeImageTags` lists every tag of the fixed `backend` package through
// the Artifact Registry v1 `packages.tags.list` collection that
// `sandboxMetadata` serves, reading all pages, and reports the tags that
// belong to the PR: `<environment ID>-<anything>`, for any head. The trailing
// `-` keeps sibling PRs apart: `wp-abcdef-12-` never prefixes a tag of PR 123.
//
// It answers about tags only. `absent` means the complete listing held no tag
// for the PR; it says nothing about untagged versions, image ownership or
// whether anything may be deleted. Every failure, including a 404, a partial
// listing, a duplicate tag or any malformed or foreign name, is `unknown` with
// a fixed reason.
import {
  absent,
  accessTokenPattern,
  hasStringFields,
  imageTagPattern,
  present,
  Unknown,
  unknown,
} from "./inventory-evidence.mjs";
import { previewImagePackage, registryEnvironment } from "./registry-policy.mjs";
import { sandboxMetadata } from "./sandbox-metadata.mjs";

const tagPrefix = `${previewImagePackage}/tags/`;
const versionPrefix = `${previewImagePackage}/versions/`;

// A Docker tag never needs URL encoding, so an encoded or otherwise unusual
// tag ID is refused rather than decoded.
// Docker versions are manifest digests: `sha256:<hex>`. The installed API
// schema allows the colon in a name, but tolerate its percent-encoded form.
const versionPattern = /^sha256(?::|%3[Aa])([0-9a-f]{64})$/;

/** One listed tag as `{ tag, digest }`, or a fixed failure. */
const readTag = (item) => {
  if (!hasStringFields(item, ["name", "version"])) throw new Unknown("tag-malformed");
  const { name, version } = item;
  const tag = name.startsWith(tagPrefix) ? name.slice(tagPrefix.length) : undefined;
  if (tag === undefined || !imageTagPattern.test(tag)) throw new Unknown("tag-malformed");
  const match = version.startsWith(versionPrefix)
    ? versionPattern.exec(version.slice(versionPrefix.length))
    : null;
  if (!match) throw new Unknown("tag-malformed");
  return { tag, digest: `sha256:${match[1]}` };
};

/**
 * Observes the tags of one PR's images across all of its heads. Resolves to
 * Evidence and never throws:
 * - `present` with `{ tags: [{ tag, digest }], sharedDigest }`, sorted by tag, when the
 *   complete listing holds at least one tag starting `<environment ID>-`.
 *   sharedDigest means a tag outside that prefix points at one of the same digests;
 * - `absent` when the complete listing holds none;
 * - `unknown` with a fixed reason otherwise.
 * Has no default transport: the caller passes `request`.
 * @param {{ desired: unknown, accessToken: unknown, request: unknown }} input
 */
export const observeImageTags = async (input) => {
  try {
    const { desired, accessToken, request } = input ?? {};
    const environmentId = registryEnvironment(desired);
    if (!environmentId) return unknown("desired-invalid");
    if (typeof accessToken !== "string" || !accessTokenPattern.test(accessToken)) {
      return unknown("credentials-invalid");
    }
    if (typeof request !== "function") return unknown("tags-unreadable");
    const prefix = `${environmentId}-`;
    const seen = new Set();
    const owned = [];
    const otherDigests = new Set();
    for await (const item of sandboxMetadata({ collection: "tags", accessToken, request })) {
      const tag = readTag(item);
      if (seen.has(tag.tag)) return unknown("tag-duplicate");
      seen.add(tag.tag);
      if (tag.tag.startsWith(prefix)) owned.push(tag);
      else otherDigests.add(tag.digest);
    }
    if (owned.length === 0) return absent();
    owned.sort((a, b) => (a.tag < b.tag ? -1 : 1));
    return present({ tags: owned, sharedDigest: owned.some(({ digest }) => otherDigests.has(digest)) });
  } catch (error) {
    return unknown(error instanceof Unknown ? error.reason : "tags-unreadable");
  }
};
