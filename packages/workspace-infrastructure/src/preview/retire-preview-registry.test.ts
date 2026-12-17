import { expect, test } from "bun:test";
import { previewDeliverySteps } from "@deskohub/workspace-cloud-run/preview-environment";

const { registryFixture, registrySuite } = await import(
  new URL("./registry-finalization.test-utils.mjs", import.meta.url).href
);
const { retirePreviewRegistry, verifyPreviewCloudRemoval } = await import(
  new URL("./retire-preview-registry.mjs", import.meta.url).href
);

test("only the unreferenced, drained preview can retire its registry and prove cloud removal", async () => {
  const ready = await registrySuite([1, 2]);
  const {
    current,
    options,
    registry,
    approvals,
    writes,
    calls,
    journals,
    step,
    pair,
    rowKey,
    leaseKey,
    isGone,
  } = await registryFixture({ ready });
  const sibling = structuredClone(registry.storage.objects);
  expect(sibling.delete(rowKey)).toBe(true);
  const start = journals.uploads().length;
  expect((await verifyPreviewCloudRemoval(options)).state).toBe("unknown");
  expect(await retirePreviewRegistry(options)).toEqual({
    state: "registry-retired",
  });
  expect(isGone()).toBe(true);
  expect(registry.storage.objects.has(rowKey)).toBe(false);
  expect(registry.storage.objects.has(leaseKey)).toBe(false);
  expect(registry.storage.objects).toEqual(sibling);
  expect(approvals.length).toBeGreaterThanOrEqual(3);
  expect(journals.uploads()).toHaveLength(start + 2);
  expect(writes).toHaveLength(previewDeliverySteps.length);
  expect(pair(step, "intent").live).toBeDefined();
  expect(pair(step, "completion").live).toBeDefined();
  expect(
    calls.filter(
      ({ method, url }: { method: string; url: URL }) =>
        method === "DELETE" &&
        url.hostname === "artifactregistry.googleapis.com"
    )
  ).toHaveLength(1);
  const n = calls.length;
  expect(await verifyPreviewCloudRemoval(options)).toEqual({
    state: "cloud-removed",
    merged: true,
    database: "absent",
  });
  expect((await retirePreviewRegistry(options)).state).toBe("unknown");
  expect(
    calls.slice(n).some(({ method }: { method: string }) => method === "DELETE")
  ).toBe(false);
  expect(journals.uploads()).toHaveLength(start + 2);
  expect(current.capture.retired).toBe(true);
}, 120000);

const refused = { state: "unknown", reason: "registry-retirement-unverified" };
type Call = { url: URL; method: string };
const mutations = (calls: ReadonlyArray<Call>) =>
  calls.filter(
    ({ method, url }) =>
      method === "DELETE" && url.hostname === "artifactregistry.googleapis.com"
  );

test("an account that still needs to retire cannot be skipped by requesting the registry", async () => {
  const { options, registry, rowKey, approvals, step, pair, calls } =
    await registryFixture({ steps: previewDeliverySteps.length - 1 });
  const original = structuredClone(registry.storage.objects.get(rowKey));
  expect(await retirePreviewRegistry(options)).toEqual(refused);
  expect(await verifyPreviewCloudRemoval(options)).toEqual(refused);
  expect(approvals).toEqual([]);
  expect(mutations(calls)).toEqual([]);
  expect(registry.storage.objects.get(rowKey)).toEqual(original);
  expect(pair(step, "intent").live).toBeUndefined();
}, 120000);

test("only separate, explicit registry approval and external reference evidence can start a retirement", async () => {
  const { options, registry, rowKey, calls, hooks, step, pair } =
    await registryFixture();
  const original = structuredClone(registry.storage.objects.get(rowKey));
  for (const field of [
    "authorizeRegistryRemoval",
    "verifyRegistryUnused",
    "verifyPublishersStopped",
    "receiptAccessToken",
    "journalAccessToken",
    "retirementAccessToken",
  ]) {
    expect(
      (await retirePreviewRegistry({ ...options, [field]: undefined })).state
    ).toBe("unknown");
  }
  for (const answer of [1, "yes", {}, null, undefined, false]) {
    hooks.unused = () => answer;
    expect(await retirePreviewRegistry(options)).toEqual(refused);
    delete hooks.unused;
    hooks.approve = () => answer;
    expect(await retirePreviewRegistry(options)).toEqual(refused);
    delete hooks.approve;
  }
  expect(mutations(calls)).toEqual([]);
  expect(pair(step, "intent").live).toBeUndefined();
  expect(registry.storage.objects.get(rowKey)).toEqual(original);
}, 120000);

test("retiring images never deletes a retained integration branch or claims it is gone", async () => {
  const {
    current,
    options,
    journals,
    step,
    pair,
    calls,
    repo,
    images,
    otherRefs,
    registry,
    rowKey,
  } = await registryFixture({ merged: false });
  expect(await retirePreviewRegistry(options)).toEqual({
    state: "registry-retired",
  });
  const start = calls.length;
  const verified = {
    state: "cloud-removed",
    merged: false,
    database: "present",
  };
  expect(await verifyPreviewCloudRemoval(options)).toEqual(verified);
  const completed = pair(step, "completion").live;
  const bytes = completed.bytes;
  const row = JSON.parse(new TextDecoder().decode(bytes));
  completed.bytes = new TextEncoder().encode(
    JSON.stringify({ ...row, after_digest: "c".repeat(64) })
  );
  expect(await verifyPreviewCloudRemoval(options)).toEqual(refused);
  completed.bytes = bytes;
  const service =
    "projects/deskohub-workspace-sandbox/locations/europe-west1/services/other-preview";
  otherRefs.revisions.push({
    name: service + "/revisions/other-preview-00001-x",
    containers: [{ image: repo.image + "@" + images[0].digest }],
  });
  expect(await verifyPreviewCloudRemoval(options)).toEqual(refused);
  otherRefs.revisions.length = 0;
  registry.storage.put(rowKey, "{}");
  expect(await verifyPreviewCloudRemoval(options)).toEqual(refused);
  registry.storage.objects.delete(rowKey);
  current.capture.stopped = false;
  expect(await verifyPreviewCloudRemoval(options)).toEqual(refused);
  current.capture.stopped = true;
  expect(await verifyPreviewCloudRemoval(options)).toEqual(verified);
  const uploads = journals.uploads().length;
  expect(await retirePreviewRegistry(options)).toEqual(refused);
  expect(journals.uploads()).toHaveLength(uploads);
  expect(
    calls.slice(start).some(({ method }: Call) => method === "DELETE")
  ).toBe(false);
  expect(mutations(calls)).toHaveLength(1);
  expect(current.capture.retired).toBe(false);
}, 120000);

for (const fault of [
  "referenced-image",
  "changed-image",
  "late-authority",
  "lost-lease",
  "uncertain-delete",
  "lost-completion",
] as const) {
  test(`repository retirement cannot repeat a possible delete on ${fault}`, async () => {
    const {
      options,
      current,
      registry,
      hooks,
      step,
      pair,
      rowKey,
      leaseKey,
      images,
      repo,
      otherRefs,
      actions,
      journals,
      calls,
      isGone,
    } = await registryFixture();
    const intent = pair(step, "intent");
    const completion = pair(step, "completion");
    const issued = fault === "uncertain-delete" || fault === "lost-completion";
    if (fault === "referenced-image") {
      otherRefs.services.push({
        name: "projects/deskohub-workspace-sandbox/locations/europe-west1/services/other-preview",
        template: { containers: [{ image: repo.image + ":" + images[0].tag }] },
      });
    }
    if (fault === "changed-image")
      images.push({ tag: "foreign", digest: "sha256:" + "f".repeat(64) });
    let sawIntent = false;
    let changed = false;
    hooks.request = (url: URL) => {
      if (!intent.live || !url.pathname.endsWith("/dockerImages") || changed)
        return;
      sawIntent = true;
      if (fault === "late-authority") current.capture.stopped = false;
      if (fault === "lost-lease") registry.storage.objects.delete(leaseKey);
      changed = true;
    };
    if (fault === "uncertain-delete") {
      hooks.deleted = () => {
        throw new Error("synthetic transport refusal");
      };
    }
    if (fault === "lost-completion") {
      actions.persisted = (_url: URL, init: RequestInit) => {
        if (init.method === "POST" && completion.live)
          throw new Error("synthetic transport refusal");
      };
    }
    expect(await retirePreviewRegistry(options)).toEqual(refused);
    expect(isGone()).toBe(issued);
    expect(Boolean(completion.live)).toBe(fault === "lost-completion");
    expect(Boolean(intent.live)).toBe(
      !["referenced-image", "changed-image"].includes(fault)
    );
    if (intent.live) expect(sawIntent).toBe(true);
    if (fault !== "lost-completion")
      expect(JSON.parse(registry.storage.objects.get(rowKey).text).status).toBe(
        "deleting"
      );
    const sent = journals.uploads().length;
    current.capture.stopped = true;
    delete hooks.request;
    delete hooks.deleted;
    delete actions.persisted;
    expect(await retirePreviewRegistry(options)).toEqual(refused);
    expect((await verifyPreviewCloudRemoval(options)).state).toBe(
      fault === "lost-completion" ? "cloud-removed" : "unknown"
    );
    expect(mutations(calls)).toHaveLength(issued ? 1 : 0);
    expect(journals.uploads()).toHaveLength(sent);
  }, 120000);
}

test("permission withdrawn at the last registry marker read prevents the repository delete", async () => {
  const { options, step, pair, rowKey, isGone, registry, calls } =
    await registryFixture();
  const intent = pair(step, "intent");
  let withdrawn = false;
  let reads = 0;
  const input = {
    ...options,
    authorizeRegistryRemoval: async () => !withdrawn,
    request: async (target: string, init: RequestInit) => {
      const url = new URL(target);
      if (
        intent.live &&
        url.searchParams.get("alt") === "media" &&
        decodeURIComponent(url.pathname).endsWith(rowKey)
      ) {
        reads++;
        if (reads === 2) withdrawn = true;
      }
      return options.request(target, init);
    },
  };
  const answer = await retirePreviewRegistry(input);
  expect(reads).toBeGreaterThanOrEqual(2);
  expect(
    calls.filter(
      ({ method, url }: { method: string; url: URL }) =>
        method === "DELETE" &&
        url.hostname === "artifactregistry.googleapis.com"
    )
  ).toEqual([]);
  expect(withdrawn).toBe(true);
  expect(isGone()).toBe(false);
  expect(answer).toEqual(refused);
  expect(JSON.parse(registry.storage.objects.get(rowKey).text).status).toBe(
    "deleting"
  );
  expect(pair(step, "completion").live).toBeUndefined();
  expect(await retirePreviewRegistry(options)).toEqual(refused);
  expect(isGone()).toBe(false);
}, 60000);
