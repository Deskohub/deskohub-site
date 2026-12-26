import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { test } from "node:test";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { previewDatabaseEndpoint } from "../../../packages/workspace-cloud-run/src/preview-identity.mjs";
import { crc32c } from "../../../packages/workspace-cloud-run/src/crc32c.mjs";
import { writeInitialDatabaseVersion } from "./initial-database-version.mjs";

// A synthetic sandbox and Neon endpoint. Nothing here reaches Google or Neon.
const repositoryId = 1015951989;
const project = "deskohub-workspace-sandbox";
const projectNumber = "759037106024";
const accessToken = "stub-access-token";
const password = "synthetic-Pa55word";
const createTime = "2026-12-15T10:31:02.123456789Z";
const etag = '"16a1b2c3d4e5f6"';
const pooledHost = "ep-quiet-sun-a1b2c3d4-pooler.eu-central-1.aws.neon.tech";
const connection = `postgresql://neondb_owner:${password}@${pooledHost}/neondb?sslmode=require`;
const databaseEndpoint = previewDatabaseEndpoint(connection);
const encode = (text) => new TextEncoder().encode(text);

const desiredFor = (pr) =>
  desiredPreviewEnvironment({
    repository_id: repositoryId,
    pr_number: pr,
    head_sha: "a".repeat(40),
    head_ref: `feat/pr-${pr}`,
  });
const desired = desiredFor(42);
const secretOf = (environment) => `${environment.environment_id}-database`;
const secretUrl = (environment = desired) =>
  `https://secretmanager.googleapis.com/v1/projects/${project}/secrets/${secretOf(environment)}`;
const emptyListingUrl = `${secretUrl()}/versions?pageSize=1&fields=versions%28name%29%2CnextPageToken`;
const initialListingUrl = `${secretUrl()}/versions?pageSize=2`;
const addVersionUrl = `${secretUrl()}:addVersion`;

const versionBody = (overrides = {}, environment = desired, version = "1") => ({
  name: `projects/${projectNumber}/secrets/${secretOf(environment)}/versions/${version}`,
  createTime,
  state: "ENABLED",
  replicationStatus: { userManaged: { replicas: [{ location: "europe-west1" }] } },
  etag,
  clientSpecifiedPayloadChecksum: true,
  ...overrides,
});

/**
 * An in-memory Secret Manager for the PR's database secret. `routes`
 * overrides the reply to the empty check, the write or the re-read.
 */
const sandbox = (routes = {}) => {
  const calls = [];
  const events = [];
  let stored = [];
  const request = async (input, init) => {
    calls.push({ input, init, body: init.body instanceof Uint8Array ? new Uint8Array(init.body) : init.body, sent: init.body });
    if (input === emptyListingUrl) {
      events.push("empty-check");
      return routes.empty ? routes.empty(stored) : Response.json(stored.length ? { versions: stored.map(({ name }) => ({ name })) } : {});
    }
    if (input === addVersionUrl && init.method === "POST") {
      events.push("add-version");
      const version = versionBody({}, desired, String(stored.length + 1));
      stored = [...stored, version];
      return routes.write ? routes.write(version) : Response.json(version);
    }
    if (input === secretUrl() + "/versions/1") {
      events.push("verified-number");
      return routes.numbered ? routes.numbered(stored[0]) : Response.json(stored[0]);
    }
    if (input === initialListingUrl) {
      events.push("re-read");
      return routes.reread ? routes.reread(stored) : Response.json({ versions: stored });
    }
    events.push("unexpected");
    return new Response(null, { status: 404 });
  };
  const authorize = async () => {
    events.push("authorize");
    return routes.authorize ? routes.authorize() : true;
  };
  return { calls, events, request, authorize, stored: () => stored };
};

const write = (fake, overrides = {}) =>
  writeInitialDatabaseVersion({
    desired,
    accessToken,
    request: fake.request,
    databaseEndpoint,
    bytes: encode(connection),
    authorize: fake.authorize,
    ...overrides,
  });

const created = { state: "created", value: { version: "1", createTime, etag } };

test("writes the verified connection once as version 1 and confirms it by re-reading", async () => {
  const fake = sandbox();
  const result = await write(fake);
  assert.deepEqual(result, created);
  assert.deepEqual(fake.events, ["empty-check", "authorize", "add-version", "re-read", "verified-number"]);
  const post = fake.calls[1];
  assert.equal(post.input, addVersionUrl);
  assert.equal(post.init.method, "POST");
  assert.equal(post.init.redirect, "error");
  assert.deepEqual(post.init.headers, {
    Accept: "application/json",
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
  });
  assert.ok(post.init.signal instanceof AbortSignal);
  const sent = JSON.parse(new TextDecoder().decode(post.body));
  assert.deepEqual(Object.keys(sent), ["payload"]);
  assert.deepEqual(Object.keys(sent.payload), ["data", "dataCrc32c"]);
  assert.equal(Buffer.from(sent.payload.data, "base64").toString("utf8"), connection);
  assert.match(sent.payload.dataCrc32c, /^[0-9]+$/);
  assert.equal(sent.payload.dataCrc32c, String(crc32c(encode(connection))));
  for (const { input, init } of fake.calls) {
    assert.ok(input.startsWith(secretUrl()), input);
    assert.ok(!input.includes(":access"), input);
    assert.equal(init.redirect, "error");
  }
});

test("sends the CRC-32C of the exact payload bytes as a decimal string", async () => {
  // "123456789" is the standard CRC-32C check input, but it is no connection.
  // Check the encoding through a connection whose checksum is computed here.
  const fake = sandbox();
  await write(fake);
  const sent = JSON.parse(new TextDecoder().decode(fake.calls[1].body));
  const decoded = Buffer.from(sent.payload.data, "base64");
  assert.equal(sent.payload.dataCrc32c, String(crc32c(new Uint8Array(decoded))));
  assert.ok(Number(sent.payload.dataCrc32c) <= 0xffffffff);
});

test("snapshots the bytes before the first await and erases every local copy", async () => {
  const bytes = encode(connection);
  const fake = sandbox();
  const pending = write(fake, { bytes });
  bytes.fill(0x41);
  assert.deepEqual(await pending, created);
  const sent = JSON.parse(new TextDecoder().decode(fake.calls[1].body));
  assert.equal(Buffer.from(sent.payload.data, "base64").toString("utf8"), connection);
  // The writer leaves the caller's buffer to the caller and erases its own.
  assert.ok(bytes.every((byte) => byte === 0x41));
  assert.ok(fake.calls[1].sent.every((byte) => byte === 0));
});

test("erases the request body on refusal after the write as well", async () => {
  const fake = sandbox({ write: () => new Response(null, { status: 500 }) });
  assert.deepEqual(await write(fake), { state: "refused", reason: "write-unconfirmed" });
  assert.ok(fake.calls[1].sent.every((byte) => byte === 0));
});

test("snapshots the target before the first await", async () => {
  const mutable = structuredClone(desired);
  const fake = sandbox();
  const pending = write(fake, { desired: mutable });
  mutable.environment_id = desiredFor(43).environment_id;
  mutable.resources.region = "us-central1";
  assert.deepEqual(await pending, created);
  for (const { input } of fake.calls) assert.ok(input.startsWith(secretUrl()), input);
});

test("invalid inputs make no request and ask for no authorization", async () => {
  const changed = structuredClone(desired);
  changed.resources.project = "deskohub-workspace-production";
  const direct = connection.replace("-pooler.", ".");
  const otherEndpoint = connection.replace("a1b2c3d4", "e5f6a7b8");
  class Exotic extends Uint8Array {}
  for (const overrides of [
    { desired: undefined },
    { desired: changed },
    { desired: { ...desired, environment_id: desiredFor(43).environment_id } },
    { accessToken: "" },
    { accessToken: "bad token" },
    { accessToken: 1 },
    { request: undefined },
    { authorize: undefined },
    { authorize: true },
    { databaseEndpoint: undefined },
    { databaseEndpoint: databaseEndpoint.toUpperCase() },
    { databaseEndpoint: "0".repeat(64) },
    { databaseEndpoint: previewDatabaseEndpoint(otherEndpoint) },
    { bytes: connection },
    { bytes: [...encode(connection)] },
    { bytes: encode(connection).buffer },
    { bytes: new Uint8Array() },
    { bytes: encode(direct), databaseEndpoint: previewDatabaseEndpoint(direct) },
    { bytes: encode(otherEndpoint) },
    { bytes: encode(`﻿${connection}`) },
    { bytes: Uint8Array.from([0xef, 0xbb, 0xbf, ...encode(connection)]) },
    { bytes: Uint8Array.from([...encode(connection), 0xff]) },
    { bytes: Uint8Array.from([...encode(connection), 0xc3]) },
    { bytes: encode(`${connection}\n`) },
    { bytes: encode(` ${connection}`) },
    { bytes: encode(`${connection}​`) },
    { bytes: encode(`${connection}&x=${"a".repeat(2048)}`) },
    { bytes: encode(connection.replace(`:${password}`, "")) },
    { bytes: encode(connection.replace("neondb_owner:", ":")) },
    { bytes: encode(`${connection}#fragment`) },
    { bytes: encode(connection.replace("postgresql:", "https:")) },
    { bytes: encode(`${connection}&host=elsewhere`) },
    { bytes: encode(connection.replace("/neondb?", "/other?")) },
    { bytes: Exotic.from(encode(direct)), databaseEndpoint: previewDatabaseEndpoint(direct) },
  ]) {
    const fake = sandbox();
    const result = await write(fake, overrides);
    assert.deepEqual(result, { state: "refused", reason: "invalid-input" }, JSON.stringify(Object.keys(overrides)));
    assert.deepEqual(fake.events, []);
  }
  assert.deepEqual(await writeInitialDatabaseVersion(), { state: "refused", reason: "invalid-input" });
  assert.deepEqual(await writeInitialDatabaseVersion(null), { state: "refused", reason: "invalid-input" });
  assert.deepEqual(
    await writeInitialDatabaseVersion({ get desired() { throw new Error(accessToken); } }),
    { state: "refused", reason: "invalid-input" },
  );
});

test("accepts a buffer view of the exact connection bytes", async () => {
  const framed = encode(`xx${connection}yy`);
  const fake = sandbox();
  assert.deepEqual(await write(fake, { bytes: framed.subarray(2, framed.length - 2) }), created);
  assert.deepEqual(await write(sandbox(), { bytes: Buffer.from(connection) }), created);
});

test("a secret with any version, or one that cannot be listed, is never written", async () => {
  const listed = (versions) => () => Response.json({ versions });
  for (const empty of [
    listed([{ name: versionBody().name }]),
    listed([{ name: versionBody({}, desired, "2").name }]),
    () => Response.json({ versions: [], nextPageToken: "next" }),
    () => new Response(null, { status: 404 }),
    () => new Response(null, { status: 403 }),
    () => { throw new Error(`synthetic failure ${accessToken}`); },
  ]) {
    const fake = sandbox({ empty });
    assert.deepEqual(await write(fake), { state: "refused", reason: "not-empty" });
    assert.deepEqual(fake.events, ["empty-check"]);
  }
});

test("only a strict true authorization allows the write", async () => {
  for (const authorize of [
    () => false,
    () => "true",
    () => 1,
    () => undefined,
    () => ({ then: undefined }),
    () => { throw new Error("revoked"); },
    () => Promise.reject(new Error("revoked")),
  ]) {
    const fake = sandbox({ authorize });
    assert.deepEqual(await write(fake), { state: "refused", reason: "unauthorized" });
    assert.deepEqual(fake.events, ["empty-check", "authorize"]);
  }
});

test("a failed, ambiguous or unexpected write reply is unconfirmed and never retried", async () => {
  const redirected = (version) => {
    const response = Response.json(version);
    Object.defineProperty(response, "redirected", { value: true });
    return response;
  };
  for (const reply of [
    () => new Response(null, { status: 500 }),
    () => new Response(null, { status: 503 }),
    () => new Response(null, { status: 409 }),
    () => new Response(null, { status: 404 }),
    () => Response.json({ error: { code: 400, message: `bad checksum ${accessToken}` } }, { status: 400 }),
    (version) => new Response(JSON.stringify(version), { status: 201 }),
    redirected,
    () => null,
    (version) => version,
    () => { throw new Error(`synthetic failure ${accessToken}`); },
    () => Promise.reject(new DOMException("synthetic timeout", "TimeoutError")),
    () => new Response("not json"),
    () => new Response(new Uint8Array([255])),
    (version) => new Response(" ".repeat(64 * 1024) + JSON.stringify(version)),
    (version) => new Response(JSON.stringify(version), { headers: { "content-length": String(1024 * 1024) } }),
    // Generation and sibling drift: anything but version 1 of this PR's secret.
    () => Response.json(versionBody({}, desired, "2")),
    () => Response.json(versionBody({}, desiredFor(43))),
    () => Response.json(versionBody({ name: `projects/${projectNumber}/secrets/${desired.environment_id}-signing/versions/1` })),
    () => Response.json(versionBody({ name: `projects/deskohub-workspace-production/secrets/${secretOf(desired)}/versions/1` })),
    () => Response.json(versionBody({ clientSpecifiedPayloadChecksum: false })),
    () => Response.json(versionBody({ clientSpecifiedPayloadChecksum: undefined })),
    () => Response.json(versionBody({ state: "DISABLED" })),
    () => Response.json(versionBody({ replicationStatus: { automatic: {} } })),
    () => Response.json(versionBody({ payload: { data: Buffer.from(connection).toString("base64") } })),
    () => Response.json(versionBody({ unexpected: true })),
  ]) {
    const fake = sandbox({ write: reply });
    assert.deepEqual(await write(fake), { state: "refused", reason: "write-unconfirmed" });
    assert.equal(fake.events.filter((event) => event === "add-version").length, 1);
    assert.ok(!fake.events.includes("unexpected"));
  }
});

test("a re-read that disagrees with the write, or shows extra writes, is unconfirmed", async () => {
  const redirected = (stored) => {
    const response = Response.json({ versions: stored });
    Object.defineProperty(response, "redirected", { value: true });
    return response;
  };
  for (const reread of [
    () => Response.json({}),
    (stored) => Response.json({ versions: [...stored, versionBody({}, desired, "2")] }),
    (stored) => Response.json({ versions: [versionBody({}, desired, "2"), ...stored] }),
    (stored) => Response.json({ versions: stored, nextPageToken: "next" }),
    () => Response.json({ versions: [versionBody({ etag: '"changed"' })] }),
    () => Response.json({ versions: [versionBody({ createTime: "2026-12-15T10:31:03Z" })] }),
    () => Response.json({ versions: [versionBody({ state: "DISABLED" })] }),
    () => Response.json({ versions: [versionBody({}, desiredFor(43))] }),
    () => Response.json({ versions: [versionBody({ clientSpecifiedPayloadChecksum: false })] }),
    () => new Response(null, { status: 500 }),
    redirected,
    () => { throw new Error(`synthetic failure ${accessToken}`); },
  ]) {
    const fake = sandbox({ reread });
    assert.deepEqual(await write(fake), { state: "refused", reason: "write-unconfirmed" });
    assert.deepEqual(fake.events, ["empty-check", "authorize", "add-version", "re-read"]);
  }
});

test("concurrent writers for two PRs touch only their own secrets", async () => {
  const other = desiredFor(43);
  const seen = [];
  const request = async (input, init) => {
    seen.push(input);
    const own = input.startsWith(secretUrl(other)) ? other : desired;
    if (input.endsWith(":addVersion") || input.endsWith("/versions/1")) return Response.json(versionBody({}, own));
    if (input.includes("pageSize=1")) return Response.json({});
    return Response.json({ versions: [versionBody({}, own)] });
  };
  const results = await Promise.all([desired, other].map((environment) =>
    writeInitialDatabaseVersion({
      desired: environment, accessToken, request, databaseEndpoint, bytes: encode(connection), authorize: async () => true,
    })));
  assert.deepEqual(results, [created, created]);
  assert.equal(seen.filter((input) => input.startsWith(secretUrl(desired))).length, 4);
  assert.equal(seen.filter((input) => input.startsWith(secretUrl(other))).length, 4);
});

test("no outcome carries the connection, token or provider text", async () => {
  const outcomes = await Promise.all([
    write(sandbox()),
    write(sandbox({ empty: () => Response.json({ versions: [{ name: versionBody().name }] }) })),
    write(sandbox({ authorize: () => false })),
    write(sandbox({ write: () => Response.json({ error: { message: `denied ${accessToken} ${connection}` } }, { status: 403 }) })),
    write(sandbox({ reread: () => { throw new Error(`${accessToken} ${connection}`); } })),
    write(sandbox(), { bytes: encode(`${connection}\n`) }),
  ]);
  const base64 = Buffer.from(connection).toString("base64");
  for (const outcome of outcomes) {
    const serialized = JSON.stringify(outcome);
    for (const fragment of [accessToken, password, connection, pooledHost, base64, databaseEndpoint, secretOf(desired), projectNumber, "denied"]) {
      assert.ok(!serialized.includes(fragment), fragment);
    }
  }
});

test("the writer independently rejects a different role or TLS policy even on the approved writer", async () => {
  for (const uri of [
    connection.replace("neondb_owner", "another_owner"),
    connection.replace("postgresql:", "postgres:"),
    connection.replace("sslmode=require", "sslmode=disable"),
    connection.replace("?sslmode=require", ""),
    connection + "&sslmode=require",
    connection + "&channel_binding=disable",
    connection + "&application_name=unverified",
  ]) {
    const fake = sandbox();
    assert.equal(previewDatabaseEndpoint(uri), databaseEndpoint);
    const result = await write(fake, { bytes: encode(uri) });
    assert.equal(result.reason, "invalid-input");
    assert.equal(fake.calls.length, 0);
  }
});

test("an agreeing listing still requires the exact numbered version to confirm the write", async () => {
  for (const numbered of [
    () => Response.json(versionBody({ etag: '"another-version"' })),
    () => Response.json(versionBody({ clientSpecifiedPayloadChecksum: false })),
    () => Response.json(versionBody({ state: "DISABLED" })),
    () => Response.json(versionBody({}, desiredFor(43))),
    () => new Response(null, { status: 404 }),
    () => { throw new Error("synthetic transport failure"); },
  ]) {
    const fake = sandbox({ numbered });
    assert.deepEqual(await write(fake), { state: "refused", reason: "write-unconfirmed" });
    assert.deepEqual(fake.events, ["empty-check", "authorize", "add-version", "re-read", "verified-number"]);
  }
});
