import assert from "node:assert/strict";
import { test } from "node:test";
import { containerHistory, mediaUrl } from "./deployment-container-history.test-utils.mjs";
import { deploymentSecretWorld } from "./deployment-secret.test-utils.mjs";
import { verifyOriginalDeploymentContainer as verify } from "./environment-secret.mjs";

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

const refuses = async (history, input, label = "") => {
  const { answer, logged } = await quietly(() => verify(input));
  assert.equal(answer, false, label);
  assert.deepEqual(logged, [], label);
};

const onlyPinnedRead = (history, generation = history.original) => {
  assert.deepEqual(history.calls.map(({ target }) => target), [mediaUrl(history.key, generation)]);
  assert.ok(history.calls.every(({ init }) => init.method === "GET" && init.body === undefined));
};

test("the original empty container is verified at its pinned generation while it is still current", async () => {
  const history = containerHistory();
  assert.equal(await verify(history.input), true);
  onlyPinnedRead(history);
});

test("the pinned empty row needs an identity-encoded media reply at the same generation", async () => {
  for (const kind of ["missing", "foreign", "encoding", "url"]) {
    const history = containerHistory();
    history.respond(() => {
      const headers = { "x-goog-generation": history.original };
      if (kind === "missing") delete headers["x-goog-generation"];
      if (kind === "foreign") headers["x-goog-generation"] = String(Number(history.original) + 1);
      if (kind === "encoding") headers["content-encoding"] = "gzip";
      const response = Response.json(structuredClone(history.emptyRow), { headers });
      if (kind === "url") Object.defineProperty(response, "url", { value: mediaUrl(history.key, "42") });
      return response;
    });
    await refuses(history, history.input, kind);
    onlyPinnedRead(history);
  }
});

test("the original stays verifiable after granting readers rewrote the row", async () => {
  const history = containerHistory();
  const granted = history.put(history.key, history.grantedRow);
  assert.notEqual(granted, history.original);
  const { answer, logged } = await quietly(() => verify(history.input));
  assert.equal(answer, true);
  assert.deepEqual(logged, []);
  onlyPinnedRead(history);
  // The rewritten row lists its readers, so it is never an original.
  await refuses(history, { ...history.input, generation: granted });
});

test("only a literal boolean comes back, never grants, generations or secret metadata", async () => {
  const history = containerHistory();
  history.put(history.key, history.grantedRow);
  const answer = await verify(history.input);
  assert.equal(typeof answer, "boolean");
  assert.ok(history.calls.every(({ target }) =>
    target.startsWith("https://storage.googleapis.com/") && !target.includes("/versions") &&
    !target.includes(":access") && !target.includes("getIamPolicy") && !target.includes("prefix=")
  ));
});

test("a missing, unknown or malformed generation is never an original", async () => {
  for (const generation of ["999999", "0", "0501", "501 ", " 501", "+501", "5e2", "", 501, 501n, null, undefined, "1".repeat(21)]) {
    const history = containerHistory();
    await refuses(history, { ...history.input, generation }, String(generation));
  }
});

test("the row has to be the same empty, created, unadopted secret with the verified creation time and etag", async () => {
  const foreign = deploymentSecretWorld({ pr: 18 });
  const control = containerHistory();
  assert.equal(await verify({ ...control.input, generation: control.put(control.key, control.emptyRow) }), true);
  for (const edit of [
    (row) => { row.status = "creating"; },
    (row) => { row.status = "updating"; },
    (row) => { row.status = "deleting"; },
    (row) => { row.status = "replacing"; },
    (row) => { row.status = "replaced"; },
    (row) => { row.status = "updated"; },
    (row) => { row.adopting = true; },
    (row) => { row.adoptionBlocked = true; },
    (row) => { row.kind = "output"; },
    (row) => { row.removalPolicy = "retain"; },
    (row) => { row.downstream = ["PreviewRecordApiSomething"]; },
    (row) => { delete row.downstream; },
    (row) => { row.bindings = [{}]; },
    (row) => { row.resourceType = "GCP.IAM.Member"; },
    (row) => { row.logicalId = "PreviewEnvironmentDatabaseSecret"; },
    (row) => { row.fqn = `Stage/${row.fqn}`; },
    (row) => { row.props.secretId = foreign.secretId; },
    (row) => { row.props.expireTime = "2027-01-01T00:00:00Z"; },
    (row) => { row.attr.name = foreign.name; },
    (row) => { row.attr.name = row.attr.name.replace(/^projects\/[^/]+/, "projects/another-project"); },
    (row) => { row.attr.secretId = foreign.secretId; },
    (row) => { row.attr.project = "another-project"; },
    (row) => { row.attr.labels = { "alchemy-stage": foreign.desired.environment_id }; },
    (row) => { row.attr.annotations = { note: "x" }; },
    (row) => { row.attr.versionAliases = { latest: "1" }; },
    (row) => { row.attr.topics = [{ name: "t" }]; },
    (row) => { row.attr.rotation = {}; },
    (row) => { row.attr.replication.userManaged.replicas.push({ location: "europe-west2" }); },
    (row) => { row.attr.createTime = "2026-12-02T10:00:00Z"; },
    (row) => { row.attr.etag = '"recreated"'; },
  ]) {
    const history = containerHistory();
    const row = structuredClone(history.emptyRow);
    edit(row);
    await refuses(history, { ...history.input, generation: history.put(history.key, row) }, String(edit));
  }
});

test("the caller's creation time and etag must match the recorded ones", async () => {
  for (const change of [
    { createTime: "2026-12-01T10:00:00.123457Z" },
    { createTime: "2026-12-01T10:00:00.123456" },
    { createTime: "2026-02-30T10:00:00Z" },
    { etag: '"16a1b2c3d4e5f7"' },
    { etag: "" },
    { etag: "with space" },
    { etag: 7 },
  ]) {
    const history = containerHistory();
    await refuses(history, { ...history.input, ...change }, JSON.stringify(change));
  }
});

test("a recreated container under the same name is not the original", async () => {
  const history = containerHistory();
  const recreated = structuredClone(history.emptyRow);
  Object.assign(recreated.attr, { createTime: "2026-12-05T08:00:00.5Z", etag: '"2b"' });
  const later = history.put(history.key, recreated);
  // The current secret is the recreated one; the pin still names the first.
  await refuses(history, { ...history.input, createTime: recreated.attr.createTime, etag: recreated.attr.etag });
  await refuses(history, { ...history.input, generation: later });
});

test("another deployment, another PR or a same-head sibling PR cannot stand in", async () => {
  const sibling = containerHistory({ pr: 18 });
  assert.equal(sibling.desired.version.head_sha, containerHistory().desired.version.head_sha);
  {
    const history = containerHistory();
    await refuses(history, { ...history.input, deploymentId: "dpl_syntheticOther18" });
    assert.ok(!history.calls.some(({ target }) => target === mediaUrl(history.key, history.original)));
  }
  {
    // The sibling's own row, copied under our key at a pinned generation.
    const history = containerHistory();
    const generation = history.put(history.key, sibling.emptyRow);
    await refuses(history, { ...history.input, generation });
  }
  {
    // Another deployment of the same PR, copied under our key.
    const history = containerHistory();
    const other = containerHistory({ deploymentId: "dpl_syntheticOther17" });
    const generation = history.put(history.key, other.emptyRow);
    await refuses(history, { ...history.input, generation });
  }
  {
    // Our row and generation, asked for under the sibling PR.
    const history = containerHistory();
    await refuses(history, { ...history.input, desired: sibling.desired });
  }
});

test("inputs are exact own plain data, snapshotted once", async () => {
  const history = containerHistory();
  const { input } = history;
  const inherited = Object.create(input);
  const withGetter = { ...input };
  Object.defineProperty(withGetter, "generation", { get: () => history.original, enumerable: true });
  const hidden = { ...input };
  Object.defineProperty(hidden, "etag", { value: input.etag, enumerable: false });
  const symbol = { ...input, [Symbol("extra")]: 1 };
  const { request: _, ...withoutRequest } = input;
  for (const candidate of [
    undefined, null, "input", [], inherited, withGetter, hidden, symbol, withoutRequest,
    { ...input, phase: "empty" },
    { ...input, desired: { ...input.desired, environment_id: "other" } },
    { ...input, desired: structuredClone({ ...input.desired, resources: { ...input.desired.resources, project: "other" } }) },
    { ...input, deploymentId: 17 },
    { ...input, deploymentId: "" },
    { ...input, accessToken: "" },
    { ...input, accessToken: "bad token\n" },
    { ...input, request: "fetch" },
  ]) {
    await refuses(history, candidate, String(candidate));
  }
  assert.deepEqual(history.calls, []);

  // Changing the caller's object after the call starts changes nothing read.
  const changing = { ...input };
  const pending = verify(changing);
  Object.assign(changing, { generation: "999", createTime: "2027-01-01T00:00:00Z", etag: '"x"', deploymentId: "dpl_x" });
  assert.equal(await pending, true);
  onlyPinnedRead(history);
});

test("transport problems are doubt, never an exception or a log line", async () => {
  const responses = [
    () => { throw new Error("offline"); },
    () => Promise.reject(new Error("reset")),
    () => new Response("{}", { status: 500 }),
    () => new Response("{}", { status: 403 }),
    () => new Response(null, { status: 302, headers: { location: "https://example.invalid/" } }),
    () => new Response("not json", { status: 200 }),
    () => new Response("null", { status: 200 }),
    () => new Response("[]", { status: 200 }),
    () => new Response(`{"pad":"${"x".repeat(2 * 1024 * 1024)}"}`, { status: 200 }),
    () => ({ status: 200, json: async () => ({}) }),
    () => { const response = Response.json({}); Object.defineProperty(response, "redirected", { value: true }); return response; },
  ];
  for (const respond of responses) {
    const history = containerHistory();
    history.respond(respond);
    await refuses(history, history.input, String(respond));
    assert.equal(history.calls.length, 1);
  }
});
