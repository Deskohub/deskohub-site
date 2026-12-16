import assert from "node:assert/strict";
import { test } from "node:test";
import {
  desiredPreviewEnvironment,
  previewEnvironmentImageRepository,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { observeRunImageReferences } from "./run-image-references.mjs";

// A synthetic Cloud Run. Every value is a stub; nothing here reaches Google.
const accessToken = "stub-access-token";
const location = "projects/deskohub-workspace-sandbox/locations/europe-west1";
const numbered = "projects/759037106024/locations/europe-west1";
const servicesPath = `/v2/${location}/services`;
const revisionsPath = `/v2/${location}/services/-/revisions`;
const repository = previewEnvironmentImageRepository;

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

/** Running images that never name one of the PR's tags or digests. */
const sibling = desiredFor(123).environment_id;
const bystanders = {
  services: [
    service(`${sibling}-api`, [`${repository}@${digest("9")}`]),
    service("workspace-backend-preview-api", [
      "europe-west1-docker.pkg.dev/deskohub-workspace-sandbox/workspace-backend-preview/backend@" + digest("1"),
      `${repository}:${sibling}-${sha("c")}`,
    ]),
  ],
  revisions: [
    revision(`${sibling}-api`, `${sibling}-api-00001-abc`, [`${repository}@${digest("9")}`]),
    revision("workspace-unrelated", "workspace-unrelated-00003-xyz", [
      "us-docker.pkg.dev/cloudrun/container/hello",
      `${repository}:latest`,
      `${repository}2:${ownTag}`,
      `${repository}/nested@${digest("1")}`,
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

test("finds the PR's images by digest or tag in any service or revision, sidecars included", async () => {
  const cases = {
    "service by digest": { services: [[...bystanders.services, service(`${id}-api`, [`${repository}@${digest("1")}`])]] },
    "sidecar by tag": {
      services: [[service("workspace-shared", ["gcr.io/example/proxy:1", `${repository}:${olderTag}`]), ...bystanders.services]],
    },
    "sibling revision by digest": {
      revisions: [bystanders.revisions, [revision(`${sibling}-api`, `${sibling}-api-00002-def`, [`${repository}@${digest("2")}`])]],
    },
    "revision by tag under the project number": {
      revisions: [[revision(`${id}-api`, `${id}-api-00001-abc`, [`${repository}:${ownTag}`], numbered)]],
    },
  };
  for (const [name, listings] of Object.entries(cases)) {
    assert.equal(await observe(cloudRun(listings).request), "present", name);
  }
});

test("the same service under a project ID and number on separate pages invalidates a match", async () => {
  const images = [`${repository}:${ownTag}`];
  const { request } = cloudRun({
    services: [[service("api", images)], [service("api", images, numbered)]],
  });
  assert.equal(await observe(request), "unknown");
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
    "untagged repository": [match, service("other", [repository])],
    "tag and digest together": [match, service("other", [`${repository}:${ownTag}@${digest("1")}`])],
    "uppercase digest": [match, service("other", [`${repository}@sha256:${"A".repeat(64)}`])],
    "short digest": [match, service("other", [`${repository}@sha256:${"a".repeat(63)}`])],
    "leading space": [match, service("other", [` ${repository}:${ownTag}`])],
    "URL instead of image": [match, service("other", [`https://${repository}:${ownTag}`])],
    "explicit https port": [match, service("other", [repository.replace("/", ":443/") + ":" + ownTag])],
    "malformed tag": [match, service("other", [`${repository}:.bad`])],
    "host in another case": [match, service("other", [`${repository.toUpperCase()}@${digest("3")}`])],
    "project number spelling": [match, service("other", [`${repository.replace("deskohub-workspace-sandbox", "759037106024")}@${digest("3")}`])],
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
    "empty tags": { tags: [] },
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
