import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  desiredPreviewEnvironment,
  previewEnvironmentLabels,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { observeCloudRunResidue, verifyFirstRunResources } from "./cloud-run-residue.mjs";

// A synthetic Cloud Run. Every value is a stub; nothing here reaches Google.
const repositoryId = 1015951989;
const accessToken = "stub-access-token";
const location = "projects/deskohub-workspace-sandbox/locations/europe-west1";
const numbered = "projects/759037106024/locations/europe-west1";
const servicesPath = `/v2/${location}/services`;
const revisionsPath = `/v2/${location}/services/-/revisions`;

const desiredFor = (pr, repository = repositoryId) =>
  desiredPreviewEnvironment({
    repository_id: repository,
    pr_number: pr,
    head_sha: "a".repeat(40),
    head_ref: `feat/pr-${pr}`,
  });

const desired = desiredFor(1);
const neighbour = desiredFor(12);
const otherRepository = desiredFor(1, 2015951989);

const labelsOf = (environment, extra = {}) => ({
  ...environment.resources.labels,
  [previewEnvironmentLabels.commit]: "a".repeat(40),
  ...extra,
});
const service = (id, labels, base = location) => ({ name: `${base}/services/${id}`, labels });
const revision = (serviceId, id, labels, base = location) => ({
  name: `${base}/services/${serviceId}/revisions/${id}`,
  labels,
});

/** Live services and revisions of other PRs and of the shared sandbox. */
const bystanders = {
  services: [
    service(neighbour.resources.services.api, labelsOf(neighbour)),
    service(otherRepository.resources.services.api, labelsOf(otherRepository)),
    service("workspace-backend-preview-api", { team: "workspace" }),
    { name: `${location}/services/workspace-unlabelled` },
  ],
  revisions: [
    revision(neighbour.resources.services.api, `${neighbour.resources.services.api}-c-${"b".repeat(16)}`, labelsOf(neighbour)),
    revision(otherRepository.resources.services["tasks-worker"], `${otherRepository.resources.services["tasks-worker"]}-00001-abc`, labelsOf(otherRepository)),
    revision("workspace-backend-preview-api", "workspace-backend-preview-api-00007-xyz"),
  ],
};

const ownService = (role = "api") =>
  service(desired.resources.services[role], labelsOf(desired));
const ownRevision = (role = "api") => {
  const id = desired.resources.services[role];
  return revision(id, `${id}-${desired.version.revision_tag}`, labelsOf(desired));
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/**
 * Serves each collection in pages of `pageSize` items and records every
 * request. `failures` replaces a collection's response.
 */
const cloudRun = ({ services = [], revisions = [], pageSize = 2, failures = {} } = {}) => {
  const lists = { services, revisions };
  const calls = [];
  const request = async (input, init = {}) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    const collection =
      url.pathname === servicesPath ? "services" : url.pathname === revisionsPath ? "revisions" : undefined;
    if (!collection || url.origin !== "https://run.googleapis.com") return json({ error: { code: 404 } }, 404);
    const failure = failures[collection];
    if (failure) return failure();
    const items = lists[collection];
    const start = Number(url.searchParams.get("pageToken") ?? 0);
    const page = items.slice(start, start + pageSize);
    const next = start + pageSize < items.length ? String(start + pageSize) : undefined;
    return json({
      ...(page.length ? { [collection]: page } : {}),
      ...(next ? { nextPageToken: next } : {}),
    });
  };
  return { request, calls };
};

const observe = (region, options = {}) =>
  observeCloudRunResidue({ desired, accessToken, request: region.request, ...options });

describe("observeCloudRunResidue", () => {
  test("reports absence across every page when only other PRs and the sandbox remain", async () => {
    const region = cloudRun(bystanders);
    assert.deepEqual(await observe(region), { services: "absent", revisions: "absent" });

    const byPath = Object.groupBy(region.calls, ({ url }) => url.pathname);
    assert.deepEqual(Object.keys(byPath).sort(), [revisionsPath, servicesPath].sort());
    // Every page of both lists was read, with the fixed minimal fields.
    assert.equal(byPath[servicesPath].length, 2);
    assert.equal(byPath[revisionsPath].length, 2);
    for (const { url, init } of region.calls) {
      assert.equal(url.origin, "https://run.googleapis.com");
      const collection = url.pathname === servicesPath ? "services" : "revisions";
      assert.equal(url.searchParams.get("fields"), `${collection}(name,labels),nextPageToken`);
      assert.equal(url.searchParams.has("showDeleted"), false);
      assert.equal(init.method ?? "GET", "GET");
    }
  });

  test("reports absence for an empty region", async () => {
    assert.deepEqual(await observe(cloudRun()), { services: "absent", revisions: "absent" });
  });

  test("reports the PR's own services and revisions on any page as present", async () => {
    const region = cloudRun({
      services: [...bystanders.services, ownService("scheduler-worker")],
      revisions: [...bystanders.revisions, ownRevision("tasks-worker")],
    });
    assert.deepEqual(await observe(region), { services: "present", revisions: "present" });
  });

  test("reports revisions whose service is gone independently of the services list", async () => {
    const region = cloudRun({ services: bystanders.services, revisions: [ownRevision()] });
    assert.deepEqual(await observe(region), { services: "absent", revisions: "present" });
  });

  test("counts unexpected names under the PR's prefix with its labels as residue", async () => {
    const id = `${desired.environment_id}-leftover`;
    const region = cloudRun({
      services: [service(id, labelsOf(desired))],
      revisions: [revision(id, `${id}-00001-abc`, labelsOf(desired))],
    });
    assert.deepEqual(await observe(region), { services: "present", revisions: "present" });
  });

  test("accepts names spelled with the sandbox project number", async () => {
    const id = desired.resources.services.api;
    const region = cloudRun({
      services: [service(id, labelsOf(desired), numbered)],
      revisions: [revision(id, `${id}-00002-def`, labelsOf(desired), numbered)],
    });
    assert.deepEqual(await observe(region), { services: "present", revisions: "present" });
  });

  test("does not mistake a PR whose number extends this one's for this PR", async () => {
    // PR 12's names start with PR 1's environment ID but not with its prefix.
    assert.ok(neighbour.resources.services.api.startsWith(desired.environment_id));
    const region = cloudRun(bystanders);
    assert.deepEqual(await observe(region), { services: "absent", revisions: "absent" });
  });

  describe("reports conflicting ownership as unknown", () => {
    const cases = {
      "a misnamed item with the PR's environment label": () => [
        "workspace-misnamed",
        { [previewEnvironmentLabels.environment]: desired.environment_id },
      ],
      "a misnamed item with the PR's repository and PR labels": () => [
        "workspace-misnamed",
        {
          [previewEnvironmentLabels.repository]: String(repositoryId),
          [previewEnvironmentLabels.pr]: "1",
        },
      ],
      "another PR's item with the PR's environment label": () => [
        neighbour.resources.services.api,
        labelsOf(neighbour, { [previewEnvironmentLabels.environment]: desired.environment_id }),
      ],
      "a canonical name with another PR's labels": (id) => [id, labelsOf(neighbour)],
      "a canonical name with another repository's labels": (id) => [id, labelsOf(otherRepository)],
      "a canonical name with a conflicting PR label": (id) => [
        id,
        labelsOf(desired, { [previewEnvironmentLabels.pr]: "12" }),
      ],
      "a canonical name without labels": (id) => [id, undefined],
    };
    for (const [name, build] of Object.entries(cases)) {
      test(name, async () => {
        const [id, labels] = build(desired.resources.services.api);
        const region = cloudRun({
          services: [...bystanders.services, ownService(), service(id, labels)],
          revisions: [...bystanders.revisions, ownRevision(), revision(id, `${id}-00003-ghi`, labels)],
        });
        assert.deepEqual(await observe(region), { services: "unknown", revisions: "unknown" });
      });
    }
  });

  describe("reports malformed evidence for one collection as unknown", () => {
    const id = desired.resources.services.api;
    const services = {
      "a revision name": revision(id, `${id}-00001-abc`, labelsOf(desired)),
      "another region": service(id, labelsOf(desired), "projects/deskohub-workspace-sandbox/locations/us-central1"),
      "another project": service("workspace-api", {}, "projects/deskohub-workspace-production/locations/europe-west1"),
      "a relative name": { name: id, labels: labelsOf(desired) },
      "an invalid resource ID": service("Workspace_API", {}),
      "a missing name": { labels: {} },
      "a non-string label": service("workspace-api", { team: 1 }),
      "a labels array": service("workspace-api", []),
      "a duplicate service": bystanders.services[2],
      "a duplicate spelled with the project number": service(
        "workspace-backend-preview-api",
        {},
        numbered
      ),
    };
    for (const [name, item] of Object.entries(services)) {
      test(`services: ${name}`, async () => {
        const region = cloudRun({ services: [...bystanders.services, item], revisions: bystanders.revisions });
        assert.deepEqual(await observe(region), { services: "unknown", revisions: "absent" });
      });
    }

    const revisions = {
      "a service name": service(id, labelsOf(desired)),
      "the service wildcard": revision("-", `${id}-00001-abc`, labelsOf(desired)),
      "another region": revision(id, `${id}-00001-abc`, labelsOf(desired), "projects/deskohub-workspace-sandbox/locations/us-east1"),
      "a duplicate revision": bystanders.revisions[0],
      "a non-string label": revision("workspace-api", "workspace-api-00001-abc", { team: null }),
    };
    for (const [name, item] of Object.entries(revisions)) {
      test(`revisions: ${name}`, async () => {
        const region = cloudRun({ services: bystanders.services, revisions: [...bystanders.revisions, item] });
        assert.deepEqual(await observe(region), { services: "absent", revisions: "unknown" });
      });
    }

    test("a non-object item", async () => {
      const region = cloudRun({ services: [...bystanders.services, "workspace-api"], revisions: bystanders.revisions });
      assert.deepEqual(await observe(region), { services: "unknown", revisions: "absent" });
    });
  });

  test("keeps a failing list unknown without affecting the other", async () => {
    const failures = {
      "a server error": () => json({ error: { code: 500, message: "stub" } }, 500),
      "a not-found error": () => json({ error: { code: 404, status: "NOT_FOUND" } }, 404),
      "a redirect": () => new Response(null, { status: 302, headers: { location: "https://example.invalid/" } }),
      "a non-JSON body": () => new Response("<html>", { status: 200 }),
      "the wrong collection": () => json({ services: [ownService()] }),
      "a thrown transport error": () => {
        throw new TypeError("stub network failure");
      },
    };
    for (const [name, failure] of Object.entries(failures)) {
      const region = cloudRun({ ...bystanders, failures: { revisions: failure } });
      assert.deepEqual(
        await observe(region),
        { services: "absent", revisions: "unknown" },
        name
      );
    }
  });

  test("returns only the two states, never names or provider text", async () => {
    const region = cloudRun({
      services: [ownService()],
      failures: { revisions: () => json({ error: { code: 500, message: desired.environment_id } }, 500) },
    });
    const result = await observe(region);
    assert.deepEqual(result, { services: "present", revisions: "unknown" });
    assert.deepEqual(Object.keys(result), ["services", "revisions"]);
  });

  test("reads nothing without a canonical scope, a valid token and a transport", async () => {
    const region = cloudRun(bystanders);
    const both = { services: "unknown", revisions: "unknown" };
    const tampered = structuredClone(desired);
    tampered.environment_id = neighbour.environment_id;
    for (const options of [
      { desired: tampered },
      { desired: { ...desired, resources: { ...desired.resources, region: "us-central1" } } },
      { desired: undefined },
      { accessToken: "" },
      { accessToken: "token with spaces" },
      { accessToken: undefined },
      { request: undefined },
      { request: "fetch" },
    ]) {
      assert.deepEqual(await observe(region, options), both);
    }
    assert.equal(region.calls.length, 0);
  });
});

describe("the complete first Cloud Run inventory", () => {
  const roles = Object.keys(desired.resources.services);
  const deployed = () => ({
    services: [...bystanders.services, ...roles.map(ownService)],
    revisions: [...bystanders.revisions, ...roles.map(ownRevision)],
    pageSize: 1,
  });
  const verified = (region, options = {}) =>
    verifyFirstRunResources({ desired, accessToken, request: region.request, ...options });

  test("finds every requested service and current revision across pages alongside sibling previews", async () => {
    const all = deployed();
    const region = cloudRun(all);
    assert.equal(await verified(region), true);
    assert.equal(region.calls.length, all.services.length + all.revisions.length);
    assert.ok(region.calls.every(({ init }) => init.method === "GET"));
  });

  for (const key of ["services", "revisions"]) {
    for (const [why, edit] of [
      ["missing", (items) => items.pop()],
      ["duplicate", (items) => items.push(structuredClone(items.at(-1)))],
      ["unexpected", (items) => items.push({ ...items.at(-1), name: items.at(-1).name + "-other" })],
      ["owned by another preview", (items) => { items.at(-1).labels = labelsOf(neighbour); }],
      ["without labels", (items) => { delete items.at(-1).labels; }],
    ]) {
      test("refuses " + key + " with an entry " + why + " on the final page", async () => {
        const all = deployed();
        edit(all[key]);
        assert.equal(await verified(cloudRun(all)), false);
      });
    }
    test("refuses a failed " + key + " listing even when the other collection matches", async () => {
      const region = cloudRun({ ...deployed(), failures: { [key]: () => json({}, 403) } });
      assert.equal(await verified(region), false);
    });
  }

  test("rejects bad input before reading either collection", async () => {
    const region = cloudRun(deployed());
    for (const options of [{ request: false }, { accessToken: " " }, { desired: otherRepository }]) {
      assert.equal(await verified(region, options), false);
    }
    assert.deepEqual(region.calls, []);
  });
});
