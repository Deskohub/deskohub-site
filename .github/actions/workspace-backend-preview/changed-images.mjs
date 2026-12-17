// Read-only image check for a preview that has moved to newer heads.
//
// A real Alchemy preview keeps every image it ever ran while an old Cloud Run
// revision may still serve it. After one or more head changes, the PR's own
// repository must therefore hold exactly the image of every prior verified
// head, each under its own canonical tag, and, once published, the latest
// head's image. Nothing else: no untagged, unknown or foreign image, no other
// package and no extra tag.
//
// `history` lists the prior verified heads of this PR and branch, oldest
// first, as `{ head_sha, deployment_id, image_digest, database_branch_id,
// writer_endpoint }` records. Every head and deployment is distinct, none
// repeats the latest head, and all share one database branch and writer
// endpoint. Every tag is rebuilt from the canonical desired environment and
// each SHA; no tag or image name is taken from the caller.
//
// Reproducible builds may give two heads the same image, so two expected
// tags may point at one Docker image of that digest. Each tag must still be
// listed exactly once, by the image listing and the tags listing alike.
import { isDeepStrictEqual } from "node:util";
import { observeChangedRepositoryImages } from "./image-tags.mjs";
import {
  accessTokenPattern,
  copyDataFields,
  digestPattern,
  hasExactKeys,
  isObject,
} from "./inventory-evidence.mjs";
import { previewImageScope } from "./registry-policy.mjs";
import { copyRolloutHistory } from "./rollout-history.mjs";

export { maxChangedHeads } from "./rollout-history.mjs";

const byTag = (a, b) => (a.tag < b.tag ? -1 : 1);

/**
 * The canonical scope and every expected `{ tag, digest }`, sorted by tag,
 * or undefined. `imageDigest` is the latest head's digest, or null while its
 * tag must not exist yet. Reads nothing.
 * @param {{ desired: unknown, history: unknown, imageDigest: unknown }} input
 */
export const readChangedImages = ({ desired, history, imageDigest }) => {
  const scope = previewImageScope(desired);
  if (!scope) return;
  if (imageDigest !== null && !(typeof imageDigest === "string" && digestPattern.test(imageDigest))) return;
  const records = copyRolloutHistory(history, scope.headSha);
  if (!records) return;
  const expected = records.map(({ head_sha: headSha, image_digest: digest }) => ({
    tag: `${scope.environmentId}-${headSha}`,
    digest,
  }));
  if (imageDigest !== null) expected.push({ tag: scope.tag, digest: imageDigest });
  expected.sort(byTag);
  return { scope, expected };
};

/**
 * Whether the complete listings of the repository hold exactly `expected`.
 * Never throws.
 * @param {{ scope: object, expected: { tag: string, digest: string }[], accessToken: string, request: Function }} input
 */
export const hasChangedImages = async ({ scope, expected, accessToken, request }) => {
  const images = await observeChangedRepositoryImages({ desired: scope.desired, accessToken, request });
  return (
    images.state === "present" &&
    isObject(images.value) &&
    hasExactKeys(images.value, ["tags"]) &&
    isDeepStrictEqual(images.value.tags, expected)
  );
};

const inputKeys = ["desired", "accessToken", "request", "history", "imageDigest"];

/**
 * Whether the PR's repository holds exactly the image of every prior verified
 * head and, unless `imageDigest` is null, the latest head's image. Read-only;
 * resolves to a boolean and never throws. Has no default transport.
 * @param {{
 *   desired: unknown,
 *   accessToken: unknown,
 *   request: unknown,
 *   history: unknown,
 *   imageDigest: unknown,
 * }} input `desired` is the latest head's canonical environment; `history`
 *   the prior verified heads, oldest first; `imageDigest` the latest head's
 *   `sha256:<hex>` digest, or null while it must not be published yet.
 * @returns {Promise<boolean>}
 */
export const verifyChangedImages = async (input) => {
  try {
    const values = copyDataFields(input, inputKeys);
    if (!values) return false;
    const { accessToken, request } = values;
    if (typeof accessToken !== "string" || !accessTokenPattern.test(accessToken)) return false;
    if (typeof request !== "function") return false;
    const changed = readChangedImages(values);
    if (!changed) return false;
    return await hasChangedImages({ ...changed, accessToken, request });
  } catch {
    return false;
  }
};
