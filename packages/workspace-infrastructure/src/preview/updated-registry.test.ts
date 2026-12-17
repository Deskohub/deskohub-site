import { expect, test } from "bun:test";

const { updatedRegistry } = await import(
  new URL("./updated-registry.test-utils.mjs", import.meta.url).href
);
const { retirePreviewRegistry, verifyPreviewCloudRemoval } = await import(
  new URL("./retire-preview-registry.mjs", import.meta.url).href
);

test("the final image removal binds every published head, including when a later dispatch verifies cleanup", async () => {
  const {
    options,
    registry,
    images,
    repo,
    otherRefs,
    current,
    pair,
    step,
    calls,
    isGone,
    rowKey,
    leaseKey,
    hooks,
  } = await updatedRegistry();
  const registryDeletes = () =>
    calls.filter(
      ({ method, url }: { method: string; url: URL }) =>
        method === "DELETE" &&
        url.hostname === "artifactregistry.googleapis.com"
    );
  const blocked = async (overrides = {}) => {
    expect(
      (await retirePreviewRegistry({ ...options, ...overrides })).state
    ).toBe("unknown");
    expect(registryDeletes()).toHaveLength(0);
    expect(pair(step, "intent").live).toBeUndefined();
    expect(JSON.parse(registry.storage.objects.get(rowKey).text).status).toBe(
      "created"
    );
  };
  expect(images).toHaveLength(2);
  const sibling = structuredClone(registry.storage.objects);
  expect(sibling.delete(rowKey)).toBe(true);
  expect(sibling.size).toBeGreaterThan(0);
  const pin = images.shift();
  await blocked();
  images.unshift(pin);
  await blocked({
    progressAccessToken: undefined,
    changeAccessToken: undefined,
    history: [],
  });
  const proof = current.progress("publishing");
  proof.softDeleted.push("931301");
  await blocked();
  proof.softDeleted.length = 0;
  const oldRef = {
    name: "projects/deskohub-workspace-sandbox/locations/europe-west1/services/other-preview/revisions/other-preview-00001-x",
    containers: [{ image: repo.image + "@" + pin.digest }],
  };
  otherRefs.revisions.push(oldRef);
  // The provider inventory must refuse a remaining reference before it
  // makes a decision about the repository's original deletion marker.
  const observed: unknown[] = [];
  hooks.unused = (permission: { image_digests: readonly string[] }) => {
    observed.push(permission.image_digests);
    return (
      Object.isFrozen(permission.image_digests) &&
      Array.isArray(permission.image_digests) &&
      permission.image_digests.includes(pin.digest) &&
      permission.image_digests.includes(images[1].digest)
    );
  };
  await blocked();
  otherRefs.revisions.length = 0;
  expect(await retirePreviewRegistry(options)).toEqual({
    state: "registry-retired",
  });
  expect(registryDeletes()).toHaveLength(1);
  expect(isGone()).toBe(true);
  expect(observed.length).toBeGreaterThan(0);
  expect(registry.storage.objects.has(leaseKey)).toBe(false);
  expect(registry.storage.objects).toEqual(sibling);
  const verified = { state: "cloud-removed", merged: true, database: "absent" };
  expect(await verifyPreviewCloudRemoval(options)).toEqual(verified);
  expect(
    (
      await verifyPreviewCloudRemoval({
        ...options,
        changeAccessToken: undefined,
        progressAccessToken: undefined,
      })
    ).state
  ).toBe("unknown");
  const publication = current.progress("publishing").live;
  const generation = publication.generation;
  publication.generation = "739201";
  expect((await verifyPreviewCloudRemoval(options)).state).toBe("unknown");
  publication.generation = generation;
  otherRefs.revisions.push(oldRef);
  expect((await verifyPreviewCloudRemoval(options)).state).toBe("unknown");
  otherRefs.revisions.length = 0;
  expect(await verifyPreviewCloudRemoval(options)).toEqual(verified);
  expect((await retirePreviewRegistry(options)).state).toBe("unknown");
  expect(registryDeletes()).toHaveLength(1);
}, 180000);
