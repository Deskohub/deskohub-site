import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { readPreviewFrontendAccess, verifyPreviewFrontendFederation } from "./frontend-access.mjs";
import { deployFrontendGrant, frontendFederation } from "./frontend-access.test-utils.mjs";
import { accessToken, desiredFor, sandbox } from "./queue.test-utils.mjs";

const desired = desiredFor(12);
const deploymentId = "dpl_one";

describe("the dedicated frontend federation pool", () => {
  const verify = ({ request }) => verifyPreviewFrontendFederation({ desired, request, accessToken });

  test("reads only the sandbox pool and all its providers, including soft-deleted providers", async () => {
    const evidence = frontendFederation();
    assert.equal(await verify(evidence), true);
    assert.equal(evidence.calls.length, 2);
    const [pool, providers] = evidence.calls;
    for (const { url, init } of evidence.calls) {
      assert.equal(init.method, "GET");
      assert.equal(init.redirect, "error");
      assert.equal(init.headers.Authorization, "Bearer " + accessToken);
      assert.equal(url.origin, "https://iam.googleapis.com");
    }
    assert.equal(pool.url.pathname, "/v1/" + evidence.pool.name);
    assert.equal(pool.url.searchParams.get("fields"), "name,state,disabled,mode");
    assert.equal(providers.url.pathname, pool.url.pathname + "/providers");
    assert.equal(providers.url.searchParams.get("showDeleted"), "true");
    assert.equal(providers.url.searchParams.get("pageSize"), "2");
    assert.equal(providers.url.searchParams.get("fields"),
      "workloadIdentityPoolProviders(name,state,disabled,attributeMapping,attributeCondition,oidc),nextPageToken");
    evidence.pool.disabled = false;
    evidence.provider.disabled = false;
    assert.equal(await verify(evidence), true);
  });

  for (const [name, change] of [
    ["another pool", ({ pool }) => { pool.name += "-pilot"; }],
    ["disabled pool", ({ pool }) => { pool.disabled = true; }],
    ["unreadable pool status", ({ pool }) => { pool.disabled = 0; }],
    ["deleted pool", ({ pool }) => { pool.state = "DELETED"; }],
    ["another mode", ({ pool }) => { pool.mode = "TRUST_DOMAIN"; }],
    ["missing provider", ({ providers }) => { providers.workloadIdentityPoolProviders = []; }],
    ["a second provider", ({ providers, provider }) => {
      providers.workloadIdentityPoolProviders.push({ ...provider, name: provider.name + "2" });
    }],
    ["an incomplete listing", ({ providers }) => { providers.nextPageToken = "more"; }],
    ["a different provider", ({ provider }) => { provider.name += "-old"; }],
    ["disabled provider", ({ provider }) => { provider.disabled = true; }],
    ["deleted provider", ({ provider }) => { provider.state = "DELETED"; }],
    ["shared subject", ({ provider }) => { provider.attributeMapping["google.subject"] = "assertion.sub"; }],
    ["another attribute", ({ provider }) => { provider.attributeMapping["attribute.other"] = "assertion.sub"; }],
    ["unrestricted audience", ({ provider }) => { provider.oidc.allowedAudiences = []; }],
    ["extra audience", ({ provider }) => { provider.oidc.allowedAudiences.push("other"); }],
    ["global issuer", ({ provider }) => { provider.oidc.issuerUri = "https://oidc.vercel.com"; }],
    ["uploaded keys", ({ provider }) => { provider.oidc.jwksJson = "{}"; }],
    ["no condition", ({ provider }) => { delete provider.attributeCondition; }],
    ...["owner_id", "project_id", "environment", "sub", "deployment_id"].map((key) => [
      "missing " + key + " restriction",
      ({ provider }) => {
        provider.attributeCondition = provider.attributeCondition.split(" && ")
          .filter((clause) => !clause.startsWith("assertion." + key)).join(" && ");
      },
    ]),
  ]) test("refuses " + name, async () => {
    const evidence = frontendFederation();
    change(evidence);
    assert.equal(await verify(evidence), false);
  });

  test("unavailable evidence never verifies, and invalid input makes no request", async () => {
    const evidence = frontendFederation();
    for (const change of [{ desired: {} }, { accessToken: " " }, { request: null }]) {
      assert.equal(await verifyPreviewFrontendFederation({
        request: evidence.request, accessToken, desired, ...change,
      }), false);
    }
    assert.equal(evidence.calls.length, 0);
    for (const status of [302, 403, 404, 500]) {
      assert.equal(await verify({ request: async () => Response.json({}, { status }) }), false);
    }
    assert.equal(await verify({ request: () => { throw new Error("private"); } }), false);
  });
});

describe("the frontend invoker's direct workload identity grant", () => {
  const setup = () => {
    const world = sandbox();
    const grant = deployFrontendGrant(world, desired, deploymentId);
    const sibling = deployFrontendGrant(world, desiredFor(123), "dpl_two");
    const options = { accessToken, desired, request: world.request, deploymentId };
    return { world, grant, sibling, read: (change = {}) => readPreviewFrontendAccess({ ...options, ...change }) };
  };

  test("pins the direct policy and settled row without exposing provider data", async () => {
    const { read, grant, sibling, world } = setup();
    assert.deepEqual(await read(), { generation: world.objects.get(grant.key).generation, etag: grant.policy.etag });
    assert.ok(world.calls.every(({ url }) => !decodeURIComponent(url).includes(sibling.email)));
    const writes = world.calls.filter(({ options }) => options.method !== "GET");
    assert.equal(writes.length, 1);
    assert.equal(writes[0].options.method, "POST");
    assert.equal(writes[0].url, "https://iam.googleapis.com/v1/projects/deskohub-workspace-sandbox/serviceAccounts/" +
      encodeURIComponent(grant.email) + ":getIamPolicy?options.requestedPolicyVersion=3");
    for (const version of [1, 3]) {
      grant.policy.version = version;
      assert.equal((await read()).etag, grant.policy.etag);
    }
  });

  for (const [name, change] of [
    ["a sibling subject", ({ grant, sibling }) => { grant.policy.bindings[0].members = [sibling.member]; }],
    ["an additional deployment", ({ grant, sibling }) => { grant.policy.bindings[0].members.push(sibling.member); }],
    ["another direct role", ({ grant }) => { grant.policy.bindings.push({ role: "roles/viewer", members: [] }); }],
    ["an unexpected role", ({ grant }) => { grant.policy.bindings[0].role = "roles/iam.serviceAccountUser"; }],
    ["conditional access", ({ grant }) => { grant.policy.bindings[0].condition = {}; }],
    ["an opaque policy", ({ grant }) => { grant.policy.version = 2; }],
    ["a missing etag", ({ grant }) => { delete grant.policy.etag; }],
    ["an invalid etag", ({ grant }) => { grant.policy.etag = "AQIDBB=="; }],
    ["an absent policy", ({ world, grant }) => world.invokerPolicies.delete(grant.email)],
    ["a missing member row", ({ world, grant }) => world.objects.delete(grant.key)],
    ["a copied sibling row", ({ world, grant, sibling }) => world.putObject(grant.key, sibling.row)],
    ["a changed input", ({ grant }) => { grant.row.props.name = "elsewhere"; }],
    ["a different output", ({ grant, sibling }) => { grant.row.attr.member = sibling.member; }],
    ["an in-flight row", ({ grant }) => { grant.row.status = "updating"; }],
    ["an adopted row", ({ grant }) => { grant.row.adopting = true; }],
    ["a rewritten row", ({ world, grant }) => world.hooks.push((url) => {
      if (url.searchParams.get("alt") === "media") world.putObject(grant.key, grant.row);
    })],
  ]) test("refuses " + name, async () => {
    const fixture = setup();
    change(fixture);
    assert.equal(await fixture.read(), undefined);
  });

  test("a malformed deployment or stage sends nothing", async () => {
    const { read, world } = setup();
    for (const input of [{ desired: {} }, { deploymentId: "dpl_*" }, { deploymentId: null }, { accessToken: "" }]) {
      assert.equal(await read(input), undefined);
    }
    assert.equal(world.calls.length, 0);
  });
});
