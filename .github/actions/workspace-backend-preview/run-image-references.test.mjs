import assert from "node:assert/strict";
import { test } from "node:test";
import {
  desiredPreviewEnvironment,
  previewImageRegistry,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { observeRunImageReferences } from "./run-image-references.mjs";

// A synthetic Cloud Run. Every value is a stub; nothing here reaches Google.
const accessToken = "stub-access-token";
const location = "projects/deskohub-workspace-sandbox/locations/europe-west1";
const numbered = "projects/759037106024/locations/europe-west1";
const servicesPath = `/v2/${location}/services`;
const revisionsPath = `/v2/${location}/services/-/revisions`;

const sha = (char) => char.repeat(40);
const digest = (char) => `sha256:${char.repeat(64)}`;
const desiredFor = (pr) =>
  desiredPreviewEnvironment({
    repository_id: 1015951989,
    pr_number: pr,
    head_sha: sha("a"),
    head_ref: `feat/pr-${pr}`,
  });

const desired = desiredFor(12);
const id = desired.environment_id;
const registry = previewImageRegistry(id);
const repository = registry.image;
const ownTag = `${id}-${sha("a")}`;
const olderTag = `${id}-${sha("b")}`;
const tags = [
  { tag: ownTag, digest: digest("1") },
  { tag: olderTag, digest: digest("2") },
];

const service = (serviceId, images, base = location) => ({
  name: `${base}/services/${serviceId}`,
  template: { containers: images.map((image) => ({ image })) },
});
const revision = (serviceId, revisionId, images, base = location) => ({
  name: `${base}/services/${serviceId}/revisions/${revisionId}`,
  containers: images.map((image) => ({ image })),
});

/** Sibling PRs whose numbers extend or prefix this PR's number. */
const siblings = [1, 120, 123, 2].map((pr) => {
  const environmentId = desiredFor(pr).environment_id;
  return { environmentId, registry: previewImageRegistry(environmentId) };
});
const sibling = siblings[2].environmentId;
const siblingImage = siblings[2].registry.image;

/** Running images that never name this PR's repository. */
const bystanders = {
  services: [
    service(`${sibling}-api`, [`${siblingImage}@${digest("1")}`]),
    service("workspace-backend-preview-api", [
      "europe-west1-docker.pkg.dev/deskohub-workspace-sandbox/workspace-backend-preview/backend@" + digest("1"),
      "europe-west1-docker.pkg.dev/deskohub-workspace-sandbox/workspace-preview-environments/backend:" + ownTag,
      `${siblingImage}:${sibling}-${sha("c")}`,
    ]),
  ],
  revisions: [
    revision(`${sibling}-api`, `${sibling}-api-00001-abc`, [`${siblingImage}@${digest("2")}`]),
    revision("workspace-unrelated", "workspace-unrelated-00003-xyz", [
      "us-docker.pkg.dev/cloudrun/container/hello",
      `${siblingImage}:latest`,
      `${siblings[2].registry.registryUri}/other@${digest("1")}`,
      `${registry.registryUri}2/backend:${ownTag}`,
      `${registry.registryUri.replace(`${id}-images`, `x${id}-images`)}/backend:${ownTag}`,
    ]),
  ],
};

/** Serves each collection's pages in order, keyed by URL path. */
const cloudRun = ({ services = [bystanders.services], revisions = [bystanders.revisions] } = {}) => {
  const calls = [];
  const pages = { [servicesPath]: ["services", services], [revisionsPath]: ["revisions", revisions] };
  const request = async (url, init) => {
    const parsed = new URL(url);
    calls.push({ url: parsed, init });
    const [collection, list] = pages[parsed.pathname] ?? assert.fail(`unexpected ${parsed.pathname}`);
    const token = parsed.searchParams.get("pageToken");
    const index = token === null ? 0 : Number(token.slice("page-".length));
    const page = list[index];
    if (page instanceof Response) return page;
    const body = page === undefined ? {} : { [collection]: page };
    if (index < list.length - 1) body.nextPageToken = `page-${index + 1}`;
    return Response.json(body);
  };
  return { request, calls };
};

const observe = (request, overrides = {}) =>
  observeRunImageReferences({ desired, accessToken, request, tags, ...overrides });

test("reads every page of both collections with image fields only", async () => {
  const { request, calls } = cloudRun({
    services: [bystanders.services, [], bystanders.services.map((item, index) => ({ ...item, name: `${item.name}-${index}` }))],
    revisions: [bystanders.revisions, undefined],
  });
  assert.equal(await observe(request), "absent");
  const byPath = (path) => calls.filter(({ url }) => url.pathname === path);
  assert.equal(byPath(servicesPath).length, 3);
  assert.equal(byPath(revisionsPath).length, 2);
  for (const { url, init } of calls) {
    const collection = url.pathname === servicesPath ? "services" : "revisions";
    const fields = collection === "services" ? "name,template(containers(image))" : "name,containers(image)";
    assert.deepEqual(url.searchParams.getAll("fields"), [`${collection}(${fields}),nextPageToken`]);
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
  }
});

test("finds the PR's images by known digest or tag in any service or revision, sidecars included", async () => {
  const cases = {
    "service by digest": { services: [[...bystanders.services, service(`${id}-api`, [`${repository}@${digest("1")}`])]] },
    "sidecar by tag": {
      services: [[service("workspace-shared", ["gcr.io/example/proxy:1", `${repository}:${olderTag}`]), ...bystanders.services]],
    },
    "sibling revision by digest": {
      revisions: [bystanders.revisions, [revision(`${sibling}-api`, `${sibling}-api-00002-def`, [`${repository}@${digest("2")}`])]],
    },
    "revision under the project number by tag": {
      revisions: [[revision(`${id}-api`, `${id}-api-00001-abc`, [`${repository}:${ownTag}`], numbered)]],
    },
  };
  for (const [name, listings] of Object.entries(cases)) {
    assert.equal(await observe(cloudRun(listings).request), "present", name);
  }
});

test("sibling repositories never count, whatever they hold", async () => {
  const images = siblings.flatMap(({ environmentId, registry: other }) => [
    `${other.image}@${digest("1")}`,
    `${other.image}:${ownTag}`,
    `${other.image}:${environmentId}-${sha("a")}`,
    `${other.image}:latest`,
    `${other.image}@${digest("7")}`,
    `${other.registryUri}/other:1`,
    `${other.image}/nested@${digest("2")}`,
    `${other.image.toUpperCase()}@${digest("1")}`,
    other.image.replace("deskohub-workspace-sandbox", "759037106024") + `@${digest("2")}`,
    other.image.replace("/", ":443/") + `:${ownTag}`,
    other.image,
  ]);
  const { request } = cloudRun({
    services: [[service(`${sibling}-api`, images)]],
    revisions: [[revision(`${sibling}-api`, `${sibling}-api-00001-abc`, images)]],
  });
  assert.equal(await observe(request), "absent");
  assert.equal(await observe(request, { tags: [] }), "absent");
});

test("the same digest on a sibling's repository is not this PR's reference", async () => {
  const shared = service(`${sibling}-api`, [`${siblingImage}@${digest("1")}`]);
  assert.equal(await observe(cloudRun({ services: [[shared]], revisions: [[]] }).request), "absent");
  const own = service(`${id}-api`, [`${repository}@${digest("1")}`]);
  assert.equal(await observe(cloudRun({ services: [[shared, own]], revisions: [[]] }).request), "present");
});

test("the same service under a project ID and number on separate pages invalidates a match", async () => {
  const images = [`${repository}:${ownTag}`];
  const { request } = cloudRun({
    services: [[service("api", images)], [service("api", images, numbered)]],
  });
  assert.equal(await observe(request), "unknown");
});

/** Every spelling that may reach the PR's repository but is not exact. */
const unverifiable = {
  "unlisted digest": `${repository}@${digest("3")}`,
  "unlisted tag of this PR": `${repository}:${id}-${sha("c")}`,
  "unknown mutable tag": `${repository}:latest`,
  "another PR's tag": `${repository}:${sibling}-${sha("a")}`,
  "another package by digest": `${registry.registryUri}/other@${digest("1")}`,
  "another package by known tag": `${registry.registryUri}/frontend:${ownTag}`,
  "nested package": `${repository}/nested@${digest("1")}`,
  "package with a suffix": `${repository}2:${ownTag}`,
  "the repository as an image": `${registry.registryUri}:${ownTag}`,
  "the repository untagged": registry.registryUri,
  "untagged backend": repository,
  "tag and digest together": `${repository}:${ownTag}@${digest("1")}`,
  "uppercase digest": `${repository}@sha256:${"A".repeat(64)}`,
  "short digest": `${repository}@sha256:${"a".repeat(63)}`,
  "another digest algorithm": `${repository}@sha512:${"1".repeat(128)}`,
  "malformed tag": `${repository}:.bad`,
  "empty tag": `${repository}:`,
  "host in another case": `${repository.toUpperCase()}@${digest("1")}`,
  "repository ID in another case": repository.replace(registry.id, registry.id.toUpperCase()) + `@${digest("1")}`,
  "project number spelling": repository.replace("deskohub-workspace-sandbox", "759037106024") + `@${digest("1")}`,
  "explicit https port": repository.replace("/", ":443/") + `:${ownTag}`,
  "fully qualified host": repository.replace("/", "./") + `:${ownTag}`,
  "another regional host": repository.replace("europe-west1-docker", "europe-docker") + `:${ownTag}`,
  "gcr host": `eu.gcr.io/deskohub-workspace-sandbox/${registry.id}/backend:${ownTag}`,
  "another project": repository.replace("deskohub-workspace-sandbox", "deskohub-workspace-production") + `@${digest("1")}`,
  "repository ID under another repository": `europe-west1-docker.pkg.dev/deskohub-workspace-sandbox/workspace-backend-preview/${registry.id}:${ownTag}`,
  "repository ID without a host": `${registry.id}/backend:${ownTag}`,
  "repository ID as a tag": `gcr.io/example/proxy:${registry.id}`,
  "URL instead of an image": `https://${repository}:${ownTag}`,
  "leading space": ` ${repository}:${ownTag}`,
};

test("any other reference to the PR's repository is doubt, even with no tags", async () => {
  const match = service(`${id}-api`, [`${repository}@${digest("1")}`]);
  for (const [name, image] of Object.entries(unverifiable)) {
    for (const [where, listings] of Object.entries({
      service: { services: [[match, service("other", [image])]] },
      sidecar: { services: [[service("other", ["gcr.io/example/proxy:1", image]), match]] },
      revision: { services: [[match]], revisions: [bystanders.revisions, [revision("other", "other-00001-abc", [image])]] },
    })) {
      assert.equal(await observe(cloudRun(listings).request), "unknown", `${name} in a ${where}`);
    }
    const alone = cloudRun({ services: [[service("other", [image])]], revisions: [[]] }).request;
    assert.equal(await observe(alone, { tags: [] }), "unknown", `${name} with no tags`);
  }
});

test("doubt about the listing or an item wins over a match", async () => {
  const match = service(`${id}-api`, [`${repository}@${digest("1")}`]);
  const { name: _name, ...nameless } = match;
  const cases = {
    "service listed twice by project ID and number": [match, service(`${id}-api`, ["gcr.io/x/y:1"], numbered)],
    "service outside the region": [match, service("other", ["gcr.io/x/y:1"], "projects/deskohub-workspace-sandbox/locations/us-central1")],
    "missing name": [match, nameless],
    "missing template": [match, { name: `${location}/services/other` }],
    "extra field": [match, { ...service("other", ["gcr.io/x/y:1"]), labels: {} }],
    "no containers": [match, service("other", [])],
    "container with an extra field": [match, { name: `${location}/services/other`, template: { containers: [{ image: "gcr.io/x/y:1", name: "c" }] } }],
    "non-string image": [match, service("other", [42])],
    "empty image": [match, service("other", [""])],
  };
  for (const [name, items] of Object.entries(cases)) {
    assert.equal(await observe(cloudRun({ services: [items] }).request), "unknown", name);
  }
  const revisions = {
    "revision missing containers": { name: `${location}/services/a/revisions/a-1` },
    "revision with a service template": { name: `${location}/services/a/revisions/a-1`, template: { containers: [{ image: "gcr.io/x/y:1" }] } },
    "revision named as a service": { name: `${location}/services/a`, containers: [{ image: "gcr.io/x/y:1" }] },
  };
  for (const [name, item] of Object.entries(revisions)) {
    assert.equal(await observe(cloudRun({ services: [[match]], revisions: [[item]] }).request), "unknown", name);
  }
});

test("no reference to the PR's repository is absent, with or without tags", async () => {
  assert.equal(await observe(cloudRun().request, { tags: [] }), "absent");
  assert.equal(await observe(cloudRun({ services: [[]], revisions: [[]] }).request), "absent");
});

test("an unreadable or partial listing is unknown", async () => {
  const failures = {
    "services 404": { services: [new Response("{}", { status: 404 })] },
    "revisions error after a match": {
      services: [[service(`${id}-api`, [`${repository}@${digest("1")}`])]],
      revisions: [bystanders.revisions, new Response("{}", { status: 500 })],
    },
    "unknown envelope key": { revisions: [new Response(JSON.stringify({ revisions: [], error: {} }))] },
  };
  for (const [name, listings] of Object.entries(failures)) {
    assert.equal(await observe(cloudRun(listings).request), "unknown", name);
  }
  const throwing = async () => {
    throw new Error("network down");
  };
  assert.equal(await observe(throwing), "unknown");
});

test("refuses invalid input without a request", async () => {
  let called = false;
  const request = async () => {
    called = true;
    return Response.json({});
  };
  const invalid = {
    "missing desired": { desired: undefined },
    "malformed token": { accessToken: "bad token" },
    "missing request": { request: undefined },
    "missing tags": { tags: undefined },
    "tags not a list": { tags: { [ownTag]: digest("1") } },
    "shared pilot repository": {
      desired: { ...desired, resources: { ...desired.resources, image_repository: "europe-west1-docker.pkg.dev/deskohub-workspace-sandbox/workspace-preview-environments/backend" } },
    },
    "sibling repository": { desired: { ...desired, resources: { ...desired.resources, image_repository: siblingImage } } },
    "non-canonical desired": { desired: { ...desired, environment_id: sibling } },
    "foreign tag": { tags: [{ tag: `${sibling}-${sha("a")}`, digest: digest("1") }] },
    "prefix without the separator": { tags: [{ tag: `${id}0-${sha("a")}`, digest: digest("1") }] },
    "duplicate tag": { tags: [tags[0], { ...tags[0], digest: digest("3") }] },
    "malformed digest": { tags: [{ tag: ownTag, digest: "sha256:abc" }] },
    "extra key": { tags: [{ ...tags[0], version: "x" }] },
    "non-object entry": { tags: [ownTag] },
  };
  for (const [name, overrides] of Object.entries(invalid)) {
    assert.equal(await observe(request, overrides), "unknown", name);
  }
  assert.equal(await observeRunImageReferences(undefined), "unknown");
  assert.equal(called, false);
});
