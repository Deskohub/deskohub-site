import {
  desiredFor,
  digest,
  isImagesRead,
  registry,
  sandbox,
  sha,
} from "./registry-deletion.test-utils.mjs";

// A synthetic preview of PR 12 that moved from head `a` through `b` to `c`.
// The repository, Cloud Run and operation fakes come from the drained
// deletion sandbox; only the image listing groups tags by digest, as Google
// lists one Docker image with every tag that points at it.
export const latest = desiredFor(12, sha("c"));
export const environmentId = latest.environment_id;
export const tagOf = (char) => `${environmentId}-${sha(char)}`;
export const latestDigest = digest("3");
export const branchId = "br-quiet-sun-12345678";
export const writerEndpoint = "e".repeat(64);

/** One prior verified head of PR 12. */
export const record = (char, imageDigest, fields = {}) => ({
  head_sha: sha(char),
  deployment_id: `dpl_${char.repeat(8)}`,
  image_digest: imageDigest,
  database_branch_id: branchId,
  writer_endpoint: writerEndpoint,
  callback_origin_digest: sha(char).padEnd(64, "0"),
  ...fields,
});

export const history = () => [record("a", digest("1")), record("b", digest("2"))];

/** The `{ tag, digest }` pairs a repository holds for `records` and the latest digest. */
export const imagesOf = (records, imageDigest = latestDigest) => [
  ...records.map((entry) => ({ tag: `${environmentId}-${entry.head_sha}`, digest: entry.image_digest })),
  ...(imageDigest === null ? [] : [{ tag: latest.version.image_tag, digest: imageDigest }]),
];

/** One `dockerImages` item carrying `tags` at `value`. */
export const imageItem = (value, tags, { packageName = "backend" } = {}) => ({
  name: `${registry.name}/dockerImages/${packageName}@${value}`,
  uri: `${registry.registryUri}/${packageName}@${value}`,
  tags,
});

/** Groups `{ tag, digest }` pairs into one image item per digest. */
export const groupedImages = (images) => {
  const byDigest = new Map();
  for (const { tag, digest: value } of images) byDigest.set(value, [...(byDigest.get(value) ?? []), tag]);
  return [...byDigest].map(([value, tags]) => imageItem(value, tags));
};

/**
 * The drained deletion sandbox holding `images` (default: both prior heads
 * and the latest). `state.imageItems`, when set, replaces the grouped image
 * listing verbatim. A caller's `intercept` runs first.
 */
export const changedSandbox = ({ intercept, images = imagesOf(history()), ...overrides } = {}) =>
  sandbox({
    images,
    ...overrides,
    intercept: async (call, state, calls) =>
      (await intercept?.(call, state, calls)) ??
      (isImagesRead(call) && state.repository
        ? Response.json({ dockerImages: state.imageItems ?? groupedImages(state.images) })
        : undefined),
  });
