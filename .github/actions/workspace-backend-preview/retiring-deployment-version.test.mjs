import assert from "node:assert/strict";
import { test } from "node:test";
import { previewSandboxProject } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { mediaUrl } from "./deployment-container-history.test-utils.mjs";
import { digest, encode, sha } from "./drain-receipt.test-utils.mjs";
import { readRetiringDeploymentVersion as read } from "./retiring-deployment-version.mjs";
import { retiringWorld, versionBodyFor } from "./retiring-deployment-version.test-utils.mjs";

const quietly = async (run) => {
  const logged = [];
  const methods = ["log", "info", "warn", "error", "debug"];
  const saved = methods.map((name) => console[name]);
  for (const name of methods) console[name] = (...args) => logged.push(args);
  try {
    return { answer: await run(), logged };
  } finally {
    methods.forEach((name, index) => { console[name] = saved[index]; });
  }
};

const refuses = async (w, input = w.input, label = "") => {
  const { answer, logged } = await quietly(() => read(input));
  assert.equal(answer, undefined, label);
  assert.deepEqual(logged, [], label);
};

const onlyReads = (w) => {
  for (const call of w.calls) {
    assert.equal(call.method, "GET", call.url);
    assert.equal(call.body, undefined, call.url);
    assert.ok(!call.url.includes(":access") && !call.url.includes("IamPolicy") && !call.url.includes("/upload/"), call.url);
  }
};

test("reads version 1 of the retiring deployment's secret through the binding that installed it", async () => {
  const w = retiringWorld();
  const { answer, logged } = await quietly(() => read(w.input));
  assert.deepEqual(answer, w.version);
  assert.deepEqual(Object.keys(answer), ["version", "createTime", "etag"]);
  assert.ok(Object.isFrozen(answer));
  assert.deepEqual(logged, []);
  onlyReads(w);
  // The original container is read at the intent's generation, twice.
  const pinned = w.calls.filter(({ url }) => url === mediaUrl(w.history.key, w.history.original));
  assert.equal(pinned.length, 2);
  const base = `https://secretmanager.googleapis.com/v1/projects/${previewSandboxProject}/secrets/`;
  const versions = w.calls.filter(({ url }) => url.startsWith(base)).map(({ url }) => url.slice(url.indexOf("/versions")));
  assert.deepEqual(versions, ["/versions?pageSize=2", "/versions/1", "/versions?pageSize=2", "/versions/1"]);
  const evidence = JSON.stringify(answer);
  for (const value of [w.input.sandboxAccessToken, w.input.bindingJournalToken, w.intent.binding_digest]) {
    assert.ok(!evidence.includes(value));
  }
});

test("the original container stays verifiable after the readers were granted", async () => {
  const w = retiringWorld();
  w.history.put(w.history.key, w.history.grantedRow);
  assert.deepEqual(await read(w.input), w.version);
});

test("a v1 record in either key is never this deployment's binding", async () => {
  for (const phase of ["intent", "confirmed"]) {
    const w = retiringWorld();
    const entry = phase === "intent" ? w.intent : w.confirmed;
    const { callback_origin_digest: _origin, ...v1 } = { ...entry, schema: "workspace-preview-runtime-binding/v1" };
    w.journal.at(w.keyOf(phase)).live.bytes = encode(v1);
    await refuses(w, w.input, phase);
  }
});

test("a missing or noncanonical record is no binding", async () => {
  const cases = {
    "no intent": (w) => { w.journal.at(w.keyOf("intent")).live = undefined; },
    "no confirmation": (w) => { w.journal.at(w.keyOf("confirmed")).live = undefined; },
    "a reordered intent": (w) => {
      w.journal.at(w.keyOf("intent")).live.bytes = encode(Object.fromEntries(Object.entries(w.intent).reverse()));
    },
    "an indented confirmation": (w) => { w.journal.at(w.keyOf("confirmed")).live.bytes = encode(w.confirmed, 1); },
    "an intent without a callback origin digest": (w) => {
      const { callback_origin_digest: _origin, ...entry } = w.intent;
      w.journal.at(w.keyOf("intent")).live.bytes = encode(entry);
    },
    "a replaced intent": (w) => { w.journal.write(w.keyOf("intent"), encode(w.intent)); },
    "a soft-deleted confirmation beside the live one": (w) => { w.journal.at(w.keyOf("confirmed")).softDeleted.push("1"); },
  };
  for (const [name, change] of Object.entries(cases)) {
    const w = retiringWorld();
    change(w);
    await refuses(w, w.input, name);
  }
});

test("every field of the pair must match the bindings or the intent it links", async () => {
  const intentCases = {
    "another commit": { head_sha: sha("c") },
    "another deployment": { vercel_deployment_id: "dpl_other17" },
    "another Neon branch": { neon_branch_id: "br-other-17" },
    "another writer": { writer_endpoint: digest("4") },
    "another callback origin": { callback_origin_digest: digest("8") },
    "another image": { image_digest: `sha256:${digest("9")}` },
    "another build generation": { build_generation: "1690000000000002" },
    "another container generation": { secret_generation: "777" },
  };
  for (const [name, overrides] of Object.entries(intentCases)) {
    const w = retiringWorld();
    const intent = { ...w.intent, ...overrides };
    w.journal.at(w.keyOf("intent")).live.bytes = encode(intent);
    await refuses(w, w.input, name);
  }
  const confirmedCases = {
    "a confirmation of another binding digest": { binding_digest: digest("4") },
    "a confirmation by another run": { run_id: "9002" },
    "a confirmation of another approval generation": { approval_generation: "1680000000000002" },
    "a confirmation of another callback origin": { callback_origin_digest: digest("8") },
    "a confirmation of another intent generation": { intent_generation: "1700000000000009" },
    "a confirmation of another intent digest": { intent_digest: digest("4") },
    "a confirmation of another version": { version_digest: digest("4") },
    "a confirmation observed before the version": { observed_at: "2026-12-16T10:11:14.000Z" },
  };
  for (const [name, overrides] of Object.entries(confirmedCases)) {
    const w = retiringWorld();
    w.journal.at(w.keyOf("confirmed")).live.bytes = encode(w.confirmedFor(overrides));
    await refuses(w, w.input, name);
  }
});

test("another PR, a stale approval or noncanonical bindings refuse before any request", async () => {
  const w = retiringWorld();
  const other = retiringWorld({ pr: 18 });
  const { bindings } = w;
  const approval = (overrides) => ({ ...bindings, approval: { ...bindings.approval, ...overrides } });
  const database = (overrides) => ({ ...bindings, database: { ...bindings.database, ...overrides } });
  const cases = {
    "another PR's bindings": other.bindings,
    "another PR's environment": { ...w.input, desired: other.desired },
    "a stale approval head": approval({ head_sha: sha("c") }),
    "a stale approval branch": approval({ head_ref: "feat/other" }),
    "a stale Neon branch": approval({ neon_branch_id: "br-other-17" }),
    "a rollout of another image": { ...bindings, rollout: { ...bindings.rollout, image: "registry.invalid/x" } },
    "a rollout for another deployment": { ...bindings, rollout: { ...bindings.rollout, deployment_id: "dpl_other17" } },
    "a malformed build generation": { ...bindings, rollout: { ...bindings.rollout, build_generation: "017" } },
    "a later database version": database({ version: "2" }),
    "another database secret": database({ secretId: other.bindings.database.secretId }),
    "a writer on another Neon project": database({ neonProjectId: "other-project" }),
    "an uppercase writer endpoint": database({ endpoint: digest("A") }),
    "a missing callback origin digest": { ...bindings, callback: {} },
    "an uppercase callback origin digest": { ...bindings, callback: { originDigest: digest("B") } },
    "a prefixed callback origin digest": { ...bindings, callback: { originDigest: `sha256:${digest("7")}` } },
    "a callback origin URL": { ...bindings, callback: { originDigest: "https://workspace-pr17-abcdef.vercel.app" } },
    "an extra callback field": { ...bindings, callback: { ...bindings.callback, origin: "https://x.invalid" } },
    "an extra binding": { ...bindings, deploymentOrigin: "https://workspace-pr17-abcdef.vercel.app" },
    "no bindings": undefined,
  };
  for (const [name, value] of Object.entries(cases)) {
    const input = value && Object.hasOwn(value, "desired") ? value : { ...w.input, bindings: value };
    const fresh = retiringWorld();
    await refuses(fresh, { ...input, request: fresh.request }, name);
    assert.equal(fresh.calls.length, 0, name);
  }
});

test("malformed scope, secret identity or tokens refuse before any request", async () => {
  const w = retiringWorld();
  const changed = structuredClone(w.desired);
  changed.resources.state.bucket = "other-bucket";
  const dependabot = structuredClone(w.desired);
  dependabot.branch.head_ref = "dependabot/npm_and_yarn/x-1.2.3";
  const cases = {
    "a foreign state bucket": { desired: changed },
    "a Dependabot branch": { desired: dependabot },
    "a missing secret": { secret: undefined },
    "a secret with an extra field": { secret: { ...w.input.secret, name: "x" } },
    "a malformed creation time": { secret: { ...w.input.secret, createTime: "yesterday" } },
    "a malformed etag": { secret: { ...w.input.secret, etag: "with space" } },
    "shared tokens": { bindingJournalToken: w.input.sandboxAccessToken },
    "a malformed token": { sandboxAccessToken: "bad token" },
    "no request": { request: undefined },
  };
  for (const [name, overrides] of Object.entries(cases)) {
    const fresh = retiringWorld();
    await refuses(fresh, { ...fresh.input, ...overrides }, name);
    assert.equal(fresh.calls.length, 0, name);
  }
  const fresh = retiringWorld();
  await refuses(fresh, { ...fresh.input, extra: true }, "an extra input field");
  for (const input of [undefined, null, "input", []]) assert.equal(await read(input), undefined, String(input));
  assert.equal(fresh.calls.length, 0);
});

test("proxies and getters refuse without being called", async () => {
  const w = retiringWorld();
  let called = false;
  const trap = (value) => new Proxy(value, { get: (target, name) => ((called = true), target[name]) });
  const getter = (value, name) => {
    const copy = { ...value };
    Object.defineProperty(copy, name, { enumerable: true, get: () => ((called = true), value[name]) });
    return copy;
  };
  for (const input of [
    trap(w.input),
    { ...w.input, secret: trap(w.input.secret) },
    { ...w.input, bindings: trap(w.bindings) },
    { ...w.input, bindings: { ...w.bindings, approval: trap(w.bindings.approval) } },
    getter(w.input, "bindings"),
    { ...w.input, secret: getter(w.input.secret, "etag") },
    { ...w.input, bindings: { ...w.bindings, callback: getter(w.bindings.callback, "originDigest") } },
  ]) {
    await refuses(w, input);
  }
  assert.equal(called, false);
  assert.equal(w.calls.length, 0);
});

test("inputs mutated after the call cannot change what is read", async () => {
  const w = retiringWorld();
  const input = structuredClone({ ...w.input, request: undefined });
  input.request = w.request;
  const pending = read(input);
  const other = retiringWorld({ pr: 18 });
  input.bindings.approval.vercel_deployment_id = other.deploymentId;
  input.bindings.callback.originDigest = digest("8");
  input.secret.etag = '"other"';
  input.desired.version.head_sha = sha("c");
  input.sandboxAccessToken = input.bindingJournalToken;
  input.request = other.request;
  assert.deepEqual(await pending, w.version);
  assert.equal(other.calls.length, 0);
});

test("a lost or recreated secret is not the original container", async () => {
  const cases = {
    "another creation time": (w) => ({ ...w.input, secret: { ...w.input.secret, createTime: "2026-12-16T10:11:12.000Z" } }),
    "another etag": (w) => ({ ...w.input, secret: { ...w.input.secret, etag: '"recreated"' } }),
    "a lost container row": (w) => { w.history.versions.clear(); },
    "a recreated row at the generation": (w) => {
      w.history.versions.get(w.history.key).set(w.history.original, { ...w.history.emptyRow, attr: {
        ...w.history.emptyRow.attr, createTime: "2026-12-16T10:11:12.000Z" } });
    },
    "a granted row at the generation": (w) => {
      w.history.versions.get(w.history.key).set(w.history.original, w.history.grantedRow);
    },
    "a deleted secret": (w) => {
      w.hooks.secret = () => Response.json({ error: { code: 404 } }, { status: 404 });
    },
    "a secret with no version": (w) => { w.secretState.listing = {}; },
  };
  for (const [name, change] of Object.entries(cases)) {
    const w = retiringWorld();
    const input = change(w) ?? w.input;
    await refuses(w, input, name);
  }
});

test("extra, later or disagreeing versions are no retiring version", async () => {
  const cases = {
    "a second version": (w) => {
      w.secretState.listing = { versions: [versionBodyFor(w.desired, w.deploymentId),
        versionBodyFor(w.desired, w.deploymentId, {}, "2")] };
    },
    "only version 2": (w) => {
      w.secretState.listing = { versions: [versionBodyFor(w.desired, w.deploymentId, {}, "2")] };
    },
    "a next page": (w) => { w.secretState.listing.nextPageToken = "next"; },
    "a disabled version": (w) => {
      w.secretState.listing = { versions: [versionBodyFor(w.desired, w.deploymentId, { state: "DISABLED" })] };
    },
    "a point read of another etag": (w) => { w.secretState.point = versionBodyFor(w.desired, w.deploymentId, { etag: '"x"' }); },
    "a version created before the intent": (w) => {
      const early = { createTime: "2026-12-16T10:11:12.000Z" };
      w.secretState.listing = { versions: [versionBodyFor(w.desired, w.deploymentId, early)] };
      w.secretState.point = versionBodyFor(w.desired, w.deploymentId, early);
    },
    "a version payload": (w) => {
      w.secretState.point = versionBodyFor(w.desired, w.deploymentId, { payload: { data: "c2VjcmV0" } });
    },
  };
  for (const [name, change] of Object.entries(cases)) {
    const w = retiringWorld();
    change(w);
    await refuses(w, w.input, name);
  }
});

test("drift between the first and final reads refuses", async () => {
  const after = (w, predicate, change) => {
    let seen = 0;
    w.hooks.before = (url) => { if (predicate(url) && ++seen === 2) change(); };
  };
  const cases = {
    "pin drift": (w) => after(w, (url) => url.searchParams.has("generation"), () => {
      w.history.versions.get(w.history.key).set(w.history.original, w.history.grantedRow);
    }),
    "version metadata drift": (w) => after(w, (url) => url.pathname.endsWith("/versions/1"), () => {
      w.secretState.point = versionBodyFor(w.desired, w.deploymentId, { etag: '"drifted"' });
      w.secretState.listing = { versions: [w.secretState.point] };
    }),
    "a second version added": (w) => after(w, (url) => url.searchParams.get("pageSize") === "2", () => {
      w.secretState.listing.versions.push(versionBodyFor(w.desired, w.deploymentId, {}, "2"));
    }),
    "a replaced confirmation": (w) => after(w, (url) => url.searchParams.get("versions") === "true" &&
        url.searchParams.get("prefix")?.endsWith("confirmed.json"), () => {
      w.journal.write(w.keyOf("confirmed"), encode(w.confirmed));
    }),
    "a replaced intent": (w) => after(w, (url) => url.searchParams.get("versions") === "true" &&
        url.searchParams.get("prefix")?.endsWith("intent.json"), () => {
      w.journal.write(w.keyOf("intent"), encode(w.intent));
    }),
  };
  for (const [name, change] of Object.entries(cases)) {
    const w = retiringWorld();
    change(w);
    await refuses(w, w.input, name);
  }
});

test("transport failures are doubt, never an exception or a log line", async () => {
  for (const failure of [
    () => { throw new Error(`synthetic ${retiringWorld().input.sandboxAccessToken}`); },
    () => new Response("not json", { status: 200 }),
    () => Response.json({ error: { message: "provider detail" } }, { status: 503 }),
  ]) {
    for (const at of [1, 4, 8, 12]) {
      const w = retiringWorld();
      w.hooks.before = (_url, count) => (count === at ? failure() : undefined);
      await refuses(w, w.input, `${at}`);
    }
  }
});
