import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  observePreviewFrontendFederation,
  previewFrontendPoolCreation,
  previewFrontendProviderCreation,
  readPreviewFrontendAccess,
  verifyPreviewFrontendFederation,
} from "./frontend-access.mjs";
import { deployFrontendGrant, frontendFederation, googleNotFound } from "./frontend-access.test-utils.mjs";
import { accessToken, desiredFor, sandbox } from "./queue.test-utils.mjs";

const desired = desiredFor(12);
const deploymentId = "dpl_one";

describe("the dedicated frontend federation pool", () => {
  const verify = ({ request }) => verifyPreviewFrontendFederation({ desired, request, accessToken });
  const observe = ({ request }) => observePreviewFrontendFederation({ request, accessToken });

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
    // An empty list is a setup state, never a verified one.
    assert.equal(await observe(evidence), name === "missing provider" ? "empty" : "unknown");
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

describe("observing the frontend federation pool for sandbox setup", () => {
  const observe = ({ request }) => observePreviewFrontendFederation({ request, accessToken });
  const verify = ({ request }) => verifyPreviewFrontendFederation({ desired, request, accessToken });

  test("reports today's configuration as present with the verifier's exact reads", async () => {
    const evidence = frontendFederation();
    const sent = () => evidence.calls.splice(0).map(({ url, init }) => ({
      url: url.href, method: init.method, headers: init.headers, redirect: init.redirect, body: init.body,
    }));
    assert.equal(await observe(evidence), "present");
    const observed = sent();
    assert.equal(await verify(evidence), true);
    assert.deepEqual(sent(), observed);
    assert.equal(observed.length, 2);
    for (const { method, headers, redirect, body } of observed) {
      assert.equal(method, "GET");
      assert.equal(body, undefined);
      assert.equal(redirect, "error");
      assert.equal(headers.Authorization, "Bearer " + accessToken);
    }
    assert.equal(observed[0].url, "https://iam.googleapis.com/v1/" + evidence.pool.name + "?fields=name,state,disabled,mode");
    assert.equal(observed[1].url, "https://iam.googleapis.com/v1/" + evidence.pool.name + "/providers?showDeleted=true&pageSize=2" +
      "&fields=workloadIdentityPoolProviders(name,state,disabled,attributeMapping,attributeCondition,oidc),nextPageToken");
  });

  test("reports absent only for Google's own NOT_FOUND on the pool, after one read", async () => {
    const evidence = frontendFederation();
    evidence.pool = undefined;
    assert.equal(await observe(evidence), "absent");
    assert.equal(evidence.calls.length, 1);
    assert.equal(await verify(evidence), false);
    for (const body of [{}, { error: { code: 404 } }, { error: { code: 404, status: "PERMISSION_DENIED" } }]) {
      assert.equal(await observe({ request: async () => Response.json(body, { status: 404 }) }), "unknown");
    }
    assert.equal(await observe({ request: async () => new Response(null, { status: 404 }) }), "unknown");
  });

  test("reports empty only for the exact active pool with a complete, empty provider list", async () => {
    for (const providers of [{}, { workloadIdentityPoolProviders: [] }]) {
      const evidence = frontendFederation();
      evidence.providers = providers;
      assert.equal(await observe(evidence), "empty");
      assert.equal(evidence.calls.length, 2);
      assert.equal(evidence.calls[1].url.searchParams.get("showDeleted"), "true");
      assert.equal(await verify(evidence), false);
      evidence.pool.disabled = false;
      assert.equal(await observe(evidence), "empty");
    }
  });

  for (const [name, change] of [
    ["an empty listing with more pages", ({ providers }) => {
      providers.workloadIdentityPoolProviders = [];
      providers.nextPageToken = "more";
    }],
    ["an omitted listing with more pages", (evidence) => { evidence.providers = { nextPageToken: "more" }; }],
    ["a listing of another shape", (evidence) => { evidence.providers = { providers: [] }; }],
    ["a non-array listing", (evidence) => { evidence.providers = { workloadIdentityPoolProviders: {} }; }],
    ["a missing provider list", (evidence) => { evidence.providers = undefined; }],
    ["only a soft-deleted provider", ({ provider }) => { provider.state = "DELETED"; }],
    ["an empty disabled pool", (evidence) => { evidence.providers = {}; evidence.pool.disabled = true; }],
    ["an empty soft-deleted pool", (evidence) => { evidence.providers = {}; evidence.pool.state = "DELETED"; }],
    ["an empty pool in another mode", (evidence) => { evidence.providers = {}; evidence.pool.mode = "TRUST_DOMAIN"; }],
    ["an empty pool with no mode", (evidence) => { evidence.providers = {}; delete evidence.pool.mode; }],
    ["an empty pool with another name", (evidence) => { evidence.providers = {}; evidence.pool.name += "x"; }],
    ["an empty pool with extra fields", (evidence) => { evidence.providers = {}; evidence.pool.expireTime = "x"; }],
    ["an incomplete provider", ({ provider }) => { delete provider.oidc; }],
    ["a provider with no state", ({ provider }) => { delete provider.state; }],
    ["a provider with extra fields", ({ provider }) => { provider.displayName = "Vercel"; }],
    ["a provider entry that is not an object", (evidence) => {
      evidence.providers.workloadIdentityPoolProviders = [null];
    }],
  ]) test("reports unknown for " + name, async () => {
    const evidence = frontendFederation();
    change(evidence);
    assert.equal(await observe(evidence), "unknown");
    assert.equal(await verify(evidence), false);
  });

  test("reports unknown for failed reads and refuses anything but explicit, valid input", async () => {
    for (const status of [200, 302, 403, 429, 500]) {
      const body = status === 200 ? [] : {};
      assert.equal(await observe({ request: async () => Response.json(body, { status }) }), "unknown");
    }
    assert.equal(await observe({ request: async () => new Response("not json") }), "unknown");
    assert.equal(await observe({ request: () => { throw new Error("private"); } }), "unknown");
    assert.equal(await observe({ request: async () => ({ status: 200 }) }), "unknown");
    const evidence = frontendFederation();
    let second = 0;
    const flaky = async (url, init) => (++second === 2 ? googleNotFound() : evidence.request(url, init));
    assert.equal(await observe({ request: flaky }), "unknown");

    const fresh = frontendFederation();
    for (const options of [
      undefined, null, [], {}, { accessToken }, { request: fresh.request },
      { accessToken, request: fresh.request, desired },
      { accessToken: " ", request: fresh.request },
      { accessToken: "", request: fresh.request },
      { accessToken: 1, request: fresh.request },
      { accessToken, request: null },
      { accessToken, request: "fetch" },
    ]) assert.equal(await observePreviewFrontendFederation(options), "unknown");
    assert.equal(await observePreviewFrontendFederation(), "unknown");
    assert.equal(fresh.calls.length, 0);
  });
});

describe("creating the frontend federation pool and provider", () => {
  const verify = ({ request }) => verifyPreviewFrontendFederation({ desired, request, accessToken });

  test("describes Google IAM v1 creates of the fixed pool and its sole provider", () => {
    const { pool, provider } = frontendFederation();
    const poolCreation = previewFrontendPoolCreation();
    assert.deepEqual(poolCreation, {
      url: "https://iam.googleapis.com/v1/projects/759037106024/locations/global/workloadIdentityPools" +
        "?workloadIdentityPoolId=workspace-vercel-deployments",
      body: { mode: "FEDERATION_ONLY" },
    });
    const { name, state, ...writable } = provider;
    const providerCreation = previewFrontendProviderCreation();
    assert.deepEqual(providerCreation, {
      url: "https://iam.googleapis.com/v1/" + pool.name + "/providers?workloadIdentityPoolProviderId=vercel",
      body: writable,
    });
    assert.equal(name, pool.name + "/providers/vercel");
    assert.equal(state, "ACTIVE");
    for (const { body } of [poolCreation, providerCreation]) {
      for (const field of ["name", "state", "disabled", "expireTime"]) assert.equal(Object.hasOwn(body, field), false);
    }
    assert.deepEqual(Object.keys(providerCreation.body.oidc), ["issuerUri", "allowedAudiences"]);
    assert.deepEqual(JSON.parse(JSON.stringify(providerCreation)), providerCreation);
  });

  test("what the creates describe is exactly what the verifier accepts", async () => {
    const evidence = frontendFederation();
    const { body: poolBody } = previewFrontendPoolCreation();
    const { body: providerBody } = previewFrontendProviderCreation();
    evidence.pool = { name: evidence.pool.name, state: "ACTIVE", ...poolBody };
    evidence.providers = {
      workloadIdentityPoolProviders: [{ name: evidence.provider.name, state: "ACTIVE", ...providerBody }],
    };
    assert.equal(await verify(evidence), true);
    assert.equal(await observePreviewFrontendFederation({ request: evidence.request, accessToken }), "present");
  });

  test("returns fresh plain objects whose mutation cannot change the verifier or later descriptions", async () => {
    const pools = [previewFrontendPoolCreation(), previewFrontendPoolCreation()];
    const providers = [previewFrontendProviderCreation(), previewFrontendProviderCreation()];
    for (const [first, second] of [pools, providers]) {
      assert.notEqual(first, second);
      assert.notEqual(first.body, second.body);
      assert.equal(Object.isFrozen(first.body), false);
      assert.equal(Object.getPrototypeOf(first), Object.prototype);
      assert.equal(Object.getPrototypeOf(first.body), Object.prototype);
    }
    assert.notEqual(providers[0].body.oidc, providers[1].body.oidc);
    assert.notEqual(providers[0].body.oidc.allowedAudiences, providers[1].body.oidc.allowedAudiences);
    assert.notEqual(providers[0].body.attributeMapping, providers[1].body.attributeMapping);

    pools[0].body.mode = "TRUST_DOMAIN";
    pools[0].url += "x";
    const { body } = providers[0];
    body.attributeMapping["google.subject"] = "assertion.sub";
    body.attributeMapping["attribute.extra"] = "assertion.sub";
    body.attributeCondition = "true";
    body.oidc.issuerUri = "https://oidc.vercel.com";
    body.oidc.allowedAudiences.push("other");
    body.oidc.jwksJson = "{}";

    assert.deepEqual(previewFrontendPoolCreation(), pools[1]);
    assert.deepEqual(previewFrontendProviderCreation(), providers[1]);
    const evidence = frontendFederation();
    assert.equal(await verify(evidence), true);
    evidence.provider.attributeMapping = { ...body.attributeMapping };
    assert.equal(await verify(evidence), false);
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
