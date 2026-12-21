import assert from "node:assert/strict";
import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import {
  confirmInitialSettingsVersion,
  databaseSecretScope,
  deploymentSecretScope,
  isEmptyPreviewSettings,
  readInitialSettingsVersion,
  readPreviewSettingsAccess,
  settingsSecretScope,
} from "./secret-version.mjs";
import { writeInitialSettingsVersion } from "./initial-settings-version.mjs";
import {
  accessToken,
  addVersionUrl,
  assertValidGeneratedSettingsPayload,
  createTime,
  databaseSecretId,
  databaseVersionBody,
  deploymentId,
  deploymentVersionBody,
  desired,
  desiredFor,
  emptyListingUrl,
  etag,
  initialListingUrl,
  inspectPostedSettingsBody,
  memberOf,
  policyEtag,
  policyUrl,
  previewApplicationSettingsVariable,
  project,
  projectNumber,
  settingsAccessBinding,
  settingsPolicyBody,
  settingsSandbox,
  settingsSecretId,
  settingsSecretUrl,
  settingsVersionBody,
  versionOneUrl,
  withOfflineGuards,
} from "./initial-settings-version.test-utils.mjs";

const created = { state: "created", value: { version: "1", createTime, etag } };
const expectedVersion = { version: "1", createTime, etag };

const write = (fake, overrides = {}) =>
  writeInitialSettingsVersion({
    desired,
    accessToken,
    request: fake.request,
    authorize: fake.authorize,
    ...overrides,
  });

// --- settingsSecretScope ---

test("settingsSecretScope derives the PR's settings secret solely from previewEnvironmentSecretId", () => {
  const scope = settingsSecretScope(desired);
  assert.ok(scope);
  assert.equal(scope.secretId, settingsSecretId(desired));
  assert.equal(scope.url, settingsSecretUrl(desired));
  assert.deepEqual(scope.canonical, desired);
  assert.notEqual(scope.secretId, databaseSecretScope(desired).secretId);
  assert.notEqual(scope.secretId, deploymentSecretScope(desired, deploymentId).secretId);
  assert.notEqual(scope.secretId, settingsSecretScope(desiredFor(43)).secretId);
  assert.notEqual(scope.url, databaseSecretScope(desired).url);
});

test("settingsSecretScope rejects non-canonical desired, proxies and getters without invoking them", () => {
  const wrongProject = structuredClone(desired);
  wrongProject.resources.project = "deskohub-workspace-production";
  const wrongRegion = structuredClone(desired);
  wrongRegion.resources.region = "us-central1";

  let trapCalled = false;
  const proxiedDesired = new Proxy(desired, {
    get(target, prop, receiver) {
      trapCalled = true;
      return Reflect.get(target, prop, receiver);
    },
  });
  const nestedProxied = structuredClone(desired);
  nestedProxied.resources = new Proxy(nestedProxied.resources, {
    get(target, prop, receiver) {
      trapCalled = true;
      return Reflect.get(target, prop, receiver);
    },
  });
  const getterDesired = structuredClone(desired);
  Object.defineProperty(getterDesired, "environment_id", {
    enumerable: true,
    get() {
      trapCalled = true;
      return desired.environment_id;
    },
  });
  const nestedGetter = structuredClone(desired);
  Object.defineProperty(nestedGetter.resources, "project", {
    enumerable: true,
    get() {
      trapCalled = true;
      return project;
    },
  });

  for (const candidate of [
    undefined,
    null,
    "wp-a272a6-42",
    wrongProject,
    wrongRegion,
    { ...desired, environment_id: desiredFor(43).environment_id },
    proxiedDesired,
    nestedProxied,
    getterDesired,
    nestedGetter,
    Object.assign(Object.create(null), desired),
  ]) {
    assert.equal(settingsSecretScope(candidate), undefined);
  }
  assert.equal(trapCalled, false);
});

// --- isEmptyPreviewSettings ---

test("isEmptyPreviewSettings lists only the PR's settings secret once by metadata", async () => {
  for (const body of [{}, { versions: [] }]) {
    const fake = settingsSandbox({ empty: () => Response.json(body) });
    const { result, logged } = await withOfflineGuards(() =>
      isEmptyPreviewSettings({ desired, accessToken, request: fake.request, now: Date.now })
    );
    assert.equal(result, true);
    assert.deepEqual(logged, []);
    assert.deepEqual(fake.events, ["empty-check"]);
    assert.equal(fake.calls.length, 1);
    const { input, init } = fake.calls[0];
    assert.equal(input, emptyListingUrl(desired));
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.body, undefined);
    assert.deepEqual(init.headers, { Accept: "application/json", Authorization: `Bearer ${accessToken}` });
    assert.ok(init.signal instanceof AbortSignal);
  }
});

test("isEmptyPreviewSettings rejects non-empty, sibling, malformed, redirected or invalid inputs", async () => {
  const redirected = Response.json({});
  Object.defineProperty(redirected, "redirected", { value: true });

  for (const empty of [
    () => Response.json({ versions: [{ name: settingsVersionBody().name }] }),
    () => Response.json({ versions: [{ name: settingsVersionBody().name, state: "DISABLED" }] }),
    () => Response.json({ versions: [{ name: settingsVersionBody().name, state: "DESTROYED" }] }),
    () => Response.json({ versions: [], nextPageToken: "next" }),
    () => Response.json({ versions: [], totalSize: 0 }),
    () => Response.json({ extra: true }),
    () => redirected,
    () => new Response(null, { status: 404 }),
    () => new Response(null, { status: 403 }),
    () => new Response("not json"),
    () => new Response(" ".repeat(64 * 1024) + "{}"),
    () => { throw new Error(`synthetic ${accessToken}`); },
  ]) {
    const fake = settingsSandbox({ empty });
    assert.equal(await isEmptyPreviewSettings({ desired, accessToken, request: fake.request }), false);
  }

  let getterInvoked = false;
  const getterOptions = {
    get desired() {
      getterInvoked = true;
      return desired;
    },
    accessToken,
    request: async () => Response.json({}),
  };
  const proxiedOptions = new Proxy({ desired, accessToken, request: async () => Response.json({}) }, {});
  for (const bad of [
    undefined,
    null,
    getterOptions,
    proxiedOptions,
    Object.assign(Object.create(null), { desired, accessToken, request: async () => Response.json({}) }),
    { desired, accessToken: "bad token", request: async () => Response.json({}) },
    { desired, accessToken, request: new Proxy(async () => Response.json({}), {}) },
  ]) {
    assert.equal(await isEmptyPreviewSettings(bad), false);
    assert.equal(await readInitialSettingsVersion(bad), undefined);
    assert.equal(await confirmInitialSettingsVersion(bad, expectedVersion), false);
  }
  assert.equal(getterInvoked, false);
});

// --- readPreviewSettingsAccess ---

test("readPreviewSettingsAccess reads the settings secret IAM policy once and returns only its etag", async () => {
  const reversed = settingsAccessBinding(desired, {
    members: [memberOf(desired, "worker"), memberOf(desired, "api")],
  });
  for (const body of [
    settingsPolicyBody(),
    settingsPolicyBody({ version: undefined }),
    settingsPolicyBody({ version: 3 }),
    settingsPolicyBody({ bindings: [reversed] }),
  ]) {
    const fake = settingsSandbox({ policy: () => Response.json(body) });
    const { result, logged } = await withOfflineGuards(() =>
      readPreviewSettingsAccess({ desired, accessToken, request: fake.request, now: Date.now })
    );
    assert.equal(result, policyEtag);
    assert.deepEqual(logged, []);
    assert.deepEqual(fake.events, ["policy-read"]);
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0].input, policyUrl(desired));
    assert.equal(fake.calls[0].init.method, "GET");
    assert.equal(fake.calls[0].init.redirect, "error");
  }
});

test("readPreviewSettingsAccess refuses foreign accounts, extra bindings, malformed replies and proxies", async () => {
  const other = desiredFor(43);
  const api = memberOf(desired, "api");
  const worker = memberOf(desired, "worker");
  for (const body of [
    settingsPolicyBody({}, other),
    settingsPolicyBody({ bindings: [settingsAccessBinding(desired, { members: [api, memberOf(other, "worker")] })] }),
    settingsPolicyBody({ bindings: [settingsAccessBinding(desired, { members: [api] })] }),
    settingsPolicyBody({ bindings: [settingsAccessBinding(desired, { members: [api, worker, memberOf(desired, "frontend-invoker")] })] }),
    settingsPolicyBody({ bindings: [settingsAccessBinding(desired, { role: "roles/secretmanager.admin" })] }),
    settingsPolicyBody({ bindings: [settingsAccessBinding(desired, { condition: { title: "t", expression: "true" } })] }),
    settingsPolicyBody({ bindings: [] }),
    settingsPolicyBody({ auditConfigs: [{ service: "allServices" }] }),
    settingsPolicyBody({ extra: true }),
    settingsPolicyBody({ etag: "with space" }),
  ]) {
    const fake = settingsSandbox({ policy: () => Response.json(body) });
    assert.equal(await readPreviewSettingsAccess({ desired, accessToken, request: fake.request }), undefined);
  }

  let invoked = false;
  const getterOptions = {
    desired,
    get accessToken() {
      invoked = true;
      return accessToken;
    },
    request: async () => Response.json(settingsPolicyBody()),
  };
  assert.equal(await readPreviewSettingsAccess(getterOptions), undefined);
  assert.equal(await readPreviewSettingsAccess(new Proxy({ desired, accessToken, request: async () => Response.json(settingsPolicyBody()) }, {})), undefined);
  assert.equal(await readPreviewSettingsAccess(null), undefined);
  assert.equal(invoked, false);
});

// --- readInitialSettingsVersion ---

test("readInitialSettingsVersion checks full sole-version listing and matching point read including client checksum", async () => {
  for (const [listedBody, pointedBody] of [
    [{ versions: [settingsVersionBody()] }, settingsVersionBody()],
    [{ versions: [settingsVersionBody({}, desired, "1", project)], totalSize: 1 }, settingsVersionBody({}, desired, "1", projectNumber)],
  ]) {
    const fake = settingsSandbox({
      reread: () => Response.json(listedBody),
      numbered: () => Response.json(pointedBody),
    });
    const { result, logged } = await withOfflineGuards(() =>
      readInitialSettingsVersion({ desired, accessToken, request: fake.request })
    );
    assert.deepEqual(result, expectedVersion);
    assert.deepEqual(Object.keys(result), ["version", "createTime", "etag"]);
    assert.deepEqual(logged, []);
    assert.deepEqual(fake.events, ["re-read", "verified-number"]);
    assert.deepEqual(fake.calls.map(({ input }) => input), [initialListingUrl(desired), versionOneUrl(desired)]);
    for (const { input, init } of fake.calls) {
      assert.ok(!input.includes(":access") && !input.includes("getIamPolicy"));
      assert.equal(init.method, "GET");
      assert.equal(init.redirect, "error");
    }
  }
});

test("readInitialSettingsVersion isolates database, deployment, sibling and rejects checksum or point-read drift", async () => {
  for (const [label, routes, expectedEvents] of [
    ["empty listing", { reread: () => Response.json({}) }, ["re-read"]],
    ["two versions", { reread: () => Response.json({ versions: [settingsVersionBody(), settingsVersionBody({}, desired, "2")] }) }, ["re-read"]],
    ["only version 2", { reread: () => Response.json({ versions: [settingsVersionBody({}, desired, "2")] }) }, ["re-read"]],
    ["nextPageToken", { reread: () => Response.json({ versions: [settingsVersionBody()], nextPageToken: "next" }) }, ["re-read"]],
    ["totalSize 2", { reread: () => Response.json({ versions: [settingsVersionBody()], totalSize: 2 }) }, ["re-read"]],
    ["database secret in listing", { reread: () => Response.json({ versions: [databaseVersionBody()] }) }, ["re-read"]],
    ["deployment secret in listing", { reread: () => Response.json({ versions: [deploymentVersionBody()] }) }, ["re-read"]],
    ["sibling PR settings secret in listing", { reread: () => Response.json({ versions: [settingsVersionBody({}, desiredFor(43))] }) }, ["re-read"]],
    ["missing checksum in listing", { reread: () => Response.json({ versions: [settingsVersionBody({ clientSpecifiedPayloadChecksum: false })] }) }, ["re-read"]],
    ["omitted checksum in listing", { reread: () => Response.json({ versions: [settingsVersionBody({ clientSpecifiedPayloadChecksum: undefined })] }) }, ["re-read"]],
    ["payload in listing", { reread: () => Response.json({ versions: [settingsVersionBody({ payload: { data: "c2VjcmV0" } })] }) }, ["re-read"]],
    ["point read checksum false", { reread: () => Response.json({ versions: [settingsVersionBody()] }), numbered: () => Response.json(settingsVersionBody({ clientSpecifiedPayloadChecksum: false })) }, ["re-read", "verified-number"]],
    ["point read checksum omitted", { reread: () => Response.json({ versions: [settingsVersionBody()] }), numbered: () => Response.json(settingsVersionBody({ clientSpecifiedPayloadChecksum: undefined })) }, ["re-read", "verified-number"]],
    ["point read etag drift", { reread: () => Response.json({ versions: [settingsVersionBody()] }), numbered: () => Response.json(settingsVersionBody({ etag: '"other"' })) }, ["re-read", "verified-number"]],
    ["point read createTime drift", { reread: () => Response.json({ versions: [settingsVersionBody()] }), numbered: () => Response.json(settingsVersionBody({ createTime: "2026-12-15T10:31:03Z" })) }, ["re-read", "verified-number"]],
    ["point read database secret", { reread: () => Response.json({ versions: [settingsVersionBody()] }), numbered: () => Response.json(databaseVersionBody()) }, ["re-read", "verified-number"]],
    ["point read deployment secret", { reread: () => Response.json({ versions: [settingsVersionBody()] }), numbered: () => Response.json(deploymentVersionBody()) }, ["re-read", "verified-number"]],
    ["point read sibling PR settings secret", { reread: () => Response.json({ versions: [settingsVersionBody()] }), numbered: () => Response.json(settingsVersionBody({}, desiredFor(43))) }, ["re-read", "verified-number"]],
    ["point read carries payload", { reread: () => Response.json({ versions: [settingsVersionBody()] }), numbered: () => Response.json(settingsVersionBody({ payload: { data: "c2VjcmV0" } })) }, ["re-read", "verified-number"]],
    ["point read 404", { reread: () => Response.json({ versions: [settingsVersionBody()] }), numbered: () => new Response(null, { status: 404 }) }, ["re-read", "verified-number"]],
  ]) {
    const fake = settingsSandbox(routes);
    assert.equal(await readInitialSettingsVersion({ desired, accessToken, request: fake.request }), undefined, label);
    assert.deepEqual(fake.events, expectedEvents, label);
  }
});

// --- confirmInitialSettingsVersion ---

test("confirmInitialSettingsVersion returns true only for exact matching { version: '1', createTime, etag }", async () => {
  const fake = settingsSandbox({
    reread: () => Response.json({ versions: [settingsVersionBody()] }),
    numbered: () => Response.json(settingsVersionBody()),
  });
  const { result, logged } = await withOfflineGuards(() =>
    confirmInitialSettingsVersion({ desired, accessToken, request: fake.request, now: Date.now }, expectedVersion)
  );
  assert.equal(result, true);
  assert.deepEqual(logged, []);
  assert.deepEqual(fake.events, ["re-read", "verified-number"]);
});

test("confirmInitialSettingsVersion NEVER returns true for undefined or invalid expected and makes no request", async () => {
  let getterInvoked = false;
  const getterExpected = {
    get version() {
      getterInvoked = true;
      return "1";
    },
    createTime,
    etag,
  };
  const proxiedExpected = new Proxy(expectedVersion, {
    get(target, prop, receiver) {
      getterInvoked = true;
      return Reflect.get(target, prop, receiver);
    },
  });

  for (const badExpected of [
    undefined,
    null,
    "1",
    {},
    { version: "1", createTime },
    { version: "1", createTime, etag, extra: true },
    { version: "2", createTime, etag },
    { version: 1, createTime, etag },
    { version: "1", createTime: "2026-02-30T10:31:02Z", etag },
    { version: "1", createTime, etag: "with space" },
    Object.assign(Object.create(null), expectedVersion),
    getterExpected,
    proxiedExpected,
  ]) {
    // Even when the secret is missing (read would return undefined), confirm must return false.
    const missingFake = settingsSandbox({ reread: () => new Response(null, { status: 404 }) });
    assert.equal(
      await confirmInitialSettingsVersion({ desired, accessToken, request: missingFake.request }, badExpected),
      false
    );
    assert.equal(missingFake.calls.length, 0);
  }
  assert.equal(getterInvoked, false);
});

test("confirmInitialSettingsVersion snapshots expected before first await and rejects drift", async () => {
  const mutableExpected = { ...expectedVersion };
  const fake = settingsSandbox({
    reread: () => Response.json({ versions: [settingsVersionBody()] }),
    numbered: () => Response.json(settingsVersionBody()),
  });
  const pending = confirmInitialSettingsVersion({ desired, accessToken, request: fake.request }, mutableExpected);
  mutableExpected.etag = '"mutated"';
  assert.equal(await pending, true);

  const driftFake = settingsSandbox({
    reread: () => Response.json({ versions: [settingsVersionBody({ etag: '"other"' })] }),
    numbered: () => Response.json(settingsVersionBody()),
  });
  assert.equal(
    await confirmInitialSettingsVersion({ desired, accessToken, request: driftFake.request }, expectedVersion),
    false
  );
  // Listing disagreed with expected, so point read was skipped.
  assert.deepEqual(driftFake.events, ["re-read"]);

  const pointDriftFake = settingsSandbox({
    reread: () => Response.json({ versions: [settingsVersionBody()] }),
    numbered: () => Response.json(settingsVersionBody({ clientSpecifiedPayloadChecksum: false })),
  });
  assert.equal(
    await confirmInitialSettingsVersion({ desired, accessToken, request: pointDriftFake.request }, expectedVersion),
    false
  );
  assert.deepEqual(pointDriftFake.events, ["re-read", "verified-number"]);
});

// --- writeInitialSettingsVersion ---

test("writeInitialSettingsVersion writes one generated canonical PR application settings version 1 with CRC-32C and confirms it", async () => {
  const fake = settingsSandbox();
  const { result, logged } = await withOfflineGuards(() => write(fake));
  assert.deepEqual(result, created);
  assert.deepEqual(Object.keys(result), ["state", "value"]);
  assert.deepEqual(Object.keys(result.value), ["version", "createTime", "etag"]);
  assert.deepEqual(logged, []);
  assert.deepEqual(fake.events, ["empty-check", "authorize", "add-version", "re-read", "verified-number"]);
  assert.equal(fake.calls.length, 4);

  const post = fake.calls[1];
  assert.equal(post.input, addVersionUrl(desired));
  assert.equal(post.init.method, "POST");
  assert.equal(post.init.redirect, "error");
  assert.deepEqual(post.init.headers, {
    Accept: "application/json",
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
  });
  assert.ok(post.init.signal instanceof AbortSignal);

  const posted = inspectPostedSettingsBody(post.body);
  assertValidGeneratedSettingsPayload(posted.text, desired);

  // Every request stays strictly under the PR's settings secret, never :access.
  for (const { input, init } of fake.calls) {
    assert.ok(input.startsWith(settingsSecretUrl(desired)), input);
    assert.ok(!input.includes(databaseSecretId(desired)), input);
    assert.ok(!input.includes(":access"), input);
    assert.equal(init.redirect, "error");
  }

  // Own mutable request body buffer is erased on exit.
  assert.ok(post.sent instanceof Uint8Array);
  assert.ok(post.sent.every((byte) => byte === 0));

  // A subsequent push on the same PR sees version 1 already present and refuses
  // before authorization, keeping one settings version through pushes.
  const nextPush = desiredFor(42, { head_sha: "b".repeat(40) });
  const pushResult = await write(fake, { desired: nextPush });
  assert.deepEqual(pushResult, { state: "refused", reason: "not-empty" });
  assert.equal(fake.events.filter((event) => event === "add-version").length, 1);
});

test("separate installations generate independent application settings and isolate PRs", async () => {
  const firstPr = desiredFor(42);
  const secondPr = desiredFor(43);
  assert.equal(firstPr.version.head_sha, secondPr.version.head_sha);

  const fakeA = settingsSandbox({}, firstPr);
  const fakeB = settingsSandbox({}, firstPr);
  const fakeC = settingsSandbox({}, secondPr);

  const [resA, resB, resC] = await Promise.all([
    writeInitialSettingsVersion({ desired: firstPr, accessToken, request: fakeA.request, authorize: fakeA.authorize }),
    writeInitialSettingsVersion({ desired: firstPr, accessToken, request: fakeB.request, authorize: fakeB.authorize }),
    writeInitialSettingsVersion({ desired: secondPr, accessToken, request: fakeC.request, authorize: fakeC.authorize }),
  ]);

  assert.deepEqual([resA, resB, resC], [created, created, created]);

  const payloadA = inspectPostedSettingsBody(fakeA.calls[1].body);
  const payloadB = inspectPostedSettingsBody(fakeB.calls[1].body);
  const payloadC = inspectPostedSettingsBody(fakeC.calls[1].body);
  const verifiedA = assertValidGeneratedSettingsPayload(payloadA.text, firstPr);
  const verifiedB = assertValidGeneratedSettingsPayload(payloadB.text, firstPr);
  const verifiedC = assertValidGeneratedSettingsPayload(payloadC.text, secondPr);

  assert.equal(new Set([payloadA.text, payloadB.text, payloadC.text]).size, 3);
  assert.equal(new Set([payloadA.base64, payloadB.base64, payloadC.base64]).size, 3);
  assert.equal(
    new Set([...verifiedA.rawSecrets, ...verifiedB.rawSecrets, ...verifiedC.rawSecrets]).size,
    12
  );

  for (const { input } of fakeA.calls) assert.ok(input.startsWith(settingsSecretUrl(firstPr)));
  for (const { input } of fakeC.calls) assert.ok(input.startsWith(settingsSecretUrl(secondPr)));
  assert.notEqual(settingsSecretUrl(firstPr), settingsSecretUrl(secondPr));
});

test("writeInitialSettingsVersion ignores process.env and never leaks secret material or logs", async () => {
  const sentinelEnvValues = {
    [previewApplicationSettingsVariable]: '{"schema":"synthetic-env-must-never-be-read"}',
    BETTER_AUTH_SECRETS: "1:synthetic-env-value-must-never-be-read-1234567",
    CHECKOUT_PAY_STATE_KEYS: "v1:synthetic-env-pay-key-never-be-read-12345678",
    ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: "K202608",
    ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1: "synthetic-env-accounting-key-never-be-read-12",
    RESERVATION_ACCESS_TOKEN_SECRET: "synthetic-env-reservation-secret-never-read-1",
  };
  const previousEnv = new Map();
  for (const [key, value] of Object.entries(sentinelEnvValues)) {
    previousEnv.set(key, process.env[key]);
    process.env[key] = value;
  }
  try {
    const happyFake = settingsSandbox();
    const { result: outcomes, logged } = await withOfflineGuards(() =>
      Promise.all([
        write(happyFake),
        write(settingsSandbox({ empty: () => Response.json({ versions: [{ name: settingsVersionBody().name }] }) })),
        write(settingsSandbox({ authorize: () => false })),
        write(settingsSandbox({ write: () => Response.json({ error: { message: `denied ${accessToken}` } }, { status: 403 }) })),
        write(settingsSandbox({ reread: () => { throw new Error(`provider-err ${accessToken}`); } })),
        write(settingsSandbox(), { accessToken: "bad token" }),
      ])
    );

    assert.deepEqual(logged, []);
    const posted = inspectPostedSettingsBody(happyFake.calls[1].body);
    const { decoded, rawSecrets } = assertValidGeneratedSettingsPayload(posted.text, desired);
    for (const sentinel of Object.values(sentinelEnvValues)) {
      assert.equal(posted.text.includes(sentinel), false);
    }

    for (const outcome of outcomes) {
      const serialized = JSON.stringify(outcome);
      for (const fragment of [
        posted.text,
        posted.base64,
        ...rawSecrets,
        decoded.BETTER_AUTH_SECRETS,
        decoded.CHECKOUT_PAY_STATE_KEYS,
        decoded.ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID,
        ...Object.values(sentinelEnvValues),
        accessToken,
        settingsSecretId(desired),
        projectNumber,
        project,
        "denied",
        "provider-err",
      ]) {
        assert.equal(serialized.includes(fragment), false);
      }
    }
  } finally {
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("writeInitialSettingsVersion erases its mutable request buffer on refusal after POST as well", async () => {
  for (const routes of [
    { write: () => new Response(null, { status: 500 }) },
    { write: () => { throw new Error("synthetic network failure"); } },
    { reread: () => Response.json({}) },
    { numbered: () => Response.json(settingsVersionBody({ etag: '"mismatch"' })) },
  ]) {
    const fake = settingsSandbox(routes);
    assert.deepEqual(await write(fake), { state: "refused", reason: "write-unconfirmed" });
    assert.ok(fake.calls[1].sent instanceof Uint8Array);
    assert.ok(fake.calls[1].sent.every((byte) => byte === 0));
  }
});

test("writeInitialSettingsVersion snapshots desired before the first await", async () => {
  const mutable = structuredClone(desired);
  const fake = settingsSandbox();
  const pending = write(fake, { desired: mutable });
  mutable.environment_id = desiredFor(43).environment_id;
  mutable.resources.region = "us-central1";
  assert.deepEqual(await pending, created);
  for (const { input } of fake.calls) {
    assert.ok(input.startsWith(settingsSecretUrl(desired)), input);
  }
});

test("writeInitialSettingsVersion enforces exact own plain data fields and rejects proxies, getters and overrides", async () => {
  const validInput = () => {
    const fake = settingsSandbox();
    return {
      fake,
      input: { desired: structuredClone(desired), accessToken, request: fake.request, authorize: fake.authorize },
    };
  };

  let trapInvoked = false;
  const recordTrap = () => {
    trapInvoked = true;
  };

  // Extra positional argument.
  {
    const { fake, input } = validInput();
    assert.deepEqual(await writeInitialSettingsVersion(input, {}), { state: "refused", reason: "invalid-input" });
    assert.deepEqual(fake.events, []);
  }
  assert.deepEqual(await writeInitialSettingsVersion(), { state: "refused", reason: "invalid-input" });
  assert.deepEqual(await writeInitialSettingsVersion(null), { state: "refused", reason: "invalid-input" });
  assert.deepEqual(await writeInitialSettingsVersion("input"), { state: "refused", reason: "invalid-input" });
  assert.deepEqual(await writeInitialSettingsVersion([]), { state: "refused", reason: "invalid-input" });

  // Proxies on top-level input, desired, nested desired, request, authorize.
  {
    const { fake, input } = validInput();
    const proxiedInput = new Proxy(input, {
      get(target, prop, receiver) {
        recordTrap();
        return Reflect.get(target, prop, receiver);
      },
      ownKeys(target) {
        recordTrap();
        return Reflect.ownKeys(target);
      },
    });
    assert.deepEqual(await writeInitialSettingsVersion(proxiedInput), { state: "refused", reason: "invalid-input" });
    assert.deepEqual(fake.events, []);
  }
  {
    const { fake, input } = validInput();
    input.desired = new Proxy(input.desired, {
      get(target, prop, receiver) {
        recordTrap();
        return Reflect.get(target, prop, receiver);
      },
    });
    assert.deepEqual(await writeInitialSettingsVersion(input), { state: "refused", reason: "invalid-input" });
    assert.deepEqual(fake.events, []);
  }
  {
    const { fake, input } = validInput();
    input.desired.resources = new Proxy(input.desired.resources, {
      get(target, prop, receiver) {
        recordTrap();
        return Reflect.get(target, prop, receiver);
      },
    });
    assert.deepEqual(await writeInitialSettingsVersion(input), { state: "refused", reason: "invalid-input" });
    assert.deepEqual(fake.events, []);
  }
  {
    const { fake, input } = validInput();
    input.request = new Proxy(input.request, {
      apply(target, thisArg, argArray) {
        recordTrap();
        return Reflect.apply(target, thisArg, argArray);
      },
    });
    assert.deepEqual(await writeInitialSettingsVersion(input), { state: "refused", reason: "invalid-input" });
    assert.deepEqual(fake.events, []);
  }
  {
    const { fake, input } = validInput();
    input.authorize = new Proxy(input.authorize, {
      apply(target, thisArg, argArray) {
        recordTrap();
        return Reflect.apply(target, thisArg, argArray);
      },
    });
    assert.deepEqual(await writeInitialSettingsVersion(input), { state: "refused", reason: "invalid-input" });
    assert.deepEqual(fake.events, []);
  }

  // Getters on every top-level field and nested desired field.
  for (const field of ["desired", "accessToken", "request", "authorize"]) {
    const { fake, input } = validInput();
    const original = input[field];
    Object.defineProperty(input, field, {
      enumerable: true,
      get() {
        recordTrap();
        return original;
      },
    });
    assert.deepEqual(await writeInitialSettingsVersion(input), { state: "refused", reason: "invalid-input" });
    assert.deepEqual(fake.events, []);
  }
  {
    const { fake, input } = validInput();
    Object.defineProperty(input.desired.resources, "region", {
      enumerable: true,
      get() {
        recordTrap();
        return "europe-west1";
      },
    });
    assert.deepEqual(await writeInitialSettingsVersion(input), { state: "refused", reason: "invalid-input" });
    assert.deepEqual(fake.events, []);
  }

  // Non-plain prototypes, non-enumerable fields, symbol fields.
  {
    const { fake, input } = validInput();
    const nullProto = Object.assign(Object.create(null), input);
    assert.deepEqual(await writeInitialSettingsVersion(nullProto), { state: "refused", reason: "invalid-input" });
    assert.deepEqual(fake.events, []);
  }
  {
    class Box {}
    const { fake, input } = validInput();
    const boxed = Object.assign(new Box(), input);
    assert.deepEqual(await writeInitialSettingsVersion(boxed), { state: "refused", reason: "invalid-input" });
    assert.deepEqual(fake.events, []);
  }
  {
    const { fake, input } = validInput();
    Object.defineProperty(input, "hidden", { value: 1, enumerable: false });
    assert.deepEqual(await writeInitialSettingsVersion(input), { state: "refused", reason: "invalid-input" });
    assert.deepEqual(fake.events, []);
  }
  {
    const { fake, input } = validInput();
    input[Symbol("extra")] = true;
    assert.deepEqual(await writeInitialSettingsVersion(input), { state: "refused", reason: "invalid-input" });
    assert.deepEqual(fake.events, []);
  }

  // Missing fields.
  for (const field of ["desired", "accessToken", "request", "authorize"]) {
    const { fake, input } = validInput();
    delete input[field];
    assert.deepEqual(await writeInitialSettingsVersion(input), { state: "refused", reason: "invalid-input" });
    assert.deepEqual(fake.events, []);
  }

  // Extra fields / override attempts for target, payload, or randomness.
  for (const extra of [
    { bytes: new Uint8Array(32) },
    { payload: "1:caller-supplied" },
    { value: "1:caller-supplied" },
    { secret: "1:caller-supplied" },
    { secretId: databaseSecretId(desired) },
    { purpose: "database" },
    { url: settingsSecretUrl(desiredFor(43)) },
    { target: settingsSecretUrl(desiredFor(43)) },
    { randomBytes: () => new Uint8Array(32) },
    { random: () => new Uint8Array(32) },
    { seed: "fixed" },
    { version: "1" },
    { extra: undefined },
    { now: Date.now },
  ]) {
    const { fake, input } = validInput();
    assert.deepEqual(
      await writeInitialSettingsVersion({ ...input, ...extra }),
      { state: "refused", reason: "invalid-input" }
    );
    assert.deepEqual(fake.events, []);
  }

  // Invalid domain field values.
  const wrongProject = structuredClone(desired);
  wrongProject.resources.project = "deskohub-workspace-production";
  for (const overrides of [
    { desired: undefined },
    { desired: wrongProject },
    { desired: { ...desired, environment_id: desiredFor(43).environment_id } },
    { accessToken: "" },
    { accessToken: "bad token" },
    { accessToken: 123 },
    { request: undefined },
    { authorize: undefined },
    { authorize: true },
  ]) {
    const fake = settingsSandbox();
    assert.deepEqual(await write(fake, overrides), { state: "refused", reason: "invalid-input" });
    assert.deepEqual(fake.events, []);
  }

  assert.equal(trapInvoked, false);
});

test("settings generation waits for an empty container and explicit authorization", async () => {
  // Count draws without retaining their contents. This file runs in its own Node test process.
  const original = crypto.randomBytes;
  let draws = 0;
  try {
    crypto.randomBytes = (...args) => {
      draws++;
      return original(...args);
    };
    syncBuiltinESMExports();
    const occupied = settingsSandbox({
      empty: () => Response.json({ versions: [{ name: settingsVersionBody().name }] }),
    });
    assert.deepEqual(await write(occupied), { state: "refused", reason: "not-empty" });
    assert.equal(draws, 0);

    const denied = settingsSandbox({ authorize: () => false });
    assert.deepEqual(await write(denied), { state: "refused", reason: "unauthorized" });
    assert.equal(draws, 0);

    const allowed = settingsSandbox({
      authorize: () => {
        assert.equal(draws, 0);
        return true;
      },
      write: version => {
        assert.equal(draws, 4);
        return Response.json(version);
      },
    });
    assert.deepEqual(await write(allowed), created);
    assert.equal(draws, 4);
  } finally {
    crypto.randomBytes = original;
    syncBuiltinESMExports();
  }
});

test("a non-empty settings secret or unreadable listing is refused before authorization", async () => {
  for (const empty of [
    () => Response.json({ versions: [{ name: settingsVersionBody().name }] }),
    () => Response.json({ versions: [{ name: settingsVersionBody({}, desired, "2").name }] }),
    () => Response.json({ versions: [{ name: settingsVersionBody().name, state: "DESTROYED" }] }),
    () => Response.json({ versions: [], nextPageToken: "next" }),
    () => new Response(null, { status: 404 }),
    () => new Response(null, { status: 403 }),
    () => { throw new Error(`synthetic ${accessToken}`); },
  ]) {
    const fake = settingsSandbox({ empty });
    assert.deepEqual(await write(fake), { state: "refused", reason: "not-empty" });
    assert.deepEqual(fake.events, ["empty-check"]);
  }
});

test("only an explicit literal true authorization permits the settings version write", async () => {
  for (const authorize of [
    () => false,
    () => "true",
    () => 1,
    () => undefined,
    () => null,
    () => ({}),
    // eslint-disable-next-line no-new-wrappers
    () => new Boolean(true),
    () => { throw new Error("revoked"); },
    () => Promise.reject(new Error("revoked")),
  ]) {
    const fake = settingsSandbox({ authorize });
    assert.deepEqual(await write(fake), { state: "refused", reason: "unauthorized" });
    assert.deepEqual(fake.events, ["empty-check", "authorize"]);
  }
});

test("uncertain, malformed, or cross-secret write replies are unconfirmed and never retried", async () => {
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
    () => { throw new Error(`synthetic ${accessToken}`); },
    () => Promise.reject(new DOMException("synthetic timeout", "TimeoutError")),
    () => new Response("not json"),
    () => new Response(new Uint8Array([255])),
    (version) => new Response(" ".repeat(64 * 1024) + JSON.stringify(version)),
    (version) => new Response(JSON.stringify(version), { headers: { "content-length": String(1024 * 1024) } }),
    // Isolation: version 2, database secret, deployment record secret, sibling PR, production project.
    () => Response.json(settingsVersionBody({}, desired, "2")),
    () => Response.json(databaseVersionBody()),
    () => Response.json(deploymentVersionBody()),
    () => Response.json(settingsVersionBody({}, desiredFor(43))),
    () => Response.json(settingsVersionBody({}, desired, "1", "deskohub-workspace-production")),
    () => Response.json(settingsVersionBody({ clientSpecifiedPayloadChecksum: false })),
    () => Response.json(settingsVersionBody({ clientSpecifiedPayloadChecksum: undefined })),
    () => Response.json(settingsVersionBody({ state: "DISABLED" })),
    () => Response.json(settingsVersionBody({ replicationStatus: { automatic: {} } })),
    () => Response.json(settingsVersionBody({ payload: { data: "c2VjcmV0" } })),
    () => Response.json(settingsVersionBody({ unexpected: true })),
  ]) {
    const fake = settingsSandbox({ write: reply });
    assert.deepEqual(await write(fake), { state: "refused", reason: "write-unconfirmed" });
    assert.equal(fake.events.filter((event) => event === "add-version").length, 1);
    assert.equal(fake.events.includes("unexpected"), false);
  }
});

test("confirmation failure on listing or point read is unconfirmed and never retries the write", async () => {
  const redirected = (stored) => {
    const response = Response.json({ versions: stored });
    Object.defineProperty(response, "redirected", { value: true });
    return response;
  };
  for (const reread of [
    () => Response.json({}),
    (stored) => Response.json({ versions: [...stored, settingsVersionBody({}, desired, "2")] }),
    (stored) => Response.json({ versions: [settingsVersionBody({}, desired, "2"), ...stored] }),
    (stored) => Response.json({ versions: stored, nextPageToken: "next" }),
    () => Response.json({ versions: [settingsVersionBody({ etag: '"changed"' })] }),
    () => Response.json({ versions: [settingsVersionBody({ createTime: "2026-12-15T10:31:03Z" })] }),
    () => Response.json({ versions: [settingsVersionBody({ state: "DISABLED" })] }),
    () => Response.json({ versions: [databaseVersionBody()] }),
    () => Response.json({ versions: [deploymentVersionBody()] }),
    () => Response.json({ versions: [settingsVersionBody({}, desiredFor(43))] }),
    () => Response.json({ versions: [settingsVersionBody({ clientSpecifiedPayloadChecksum: false })] }),
    () => new Response(null, { status: 500 }),
    redirected,
    () => { throw new Error(`synthetic ${accessToken}`); },
  ]) {
    const fake = settingsSandbox({ reread });
    assert.deepEqual(await write(fake), { state: "refused", reason: "write-unconfirmed" });
    assert.deepEqual(fake.events, ["empty-check", "authorize", "add-version", "re-read"]);
  }

  for (const numbered of [
    () => Response.json(settingsVersionBody({ etag: '"another-version"' })),
    () => Response.json(settingsVersionBody({ createTime: "2026-12-15T10:31:03Z" })),
    () => Response.json(settingsVersionBody({ clientSpecifiedPayloadChecksum: false })),
    () => Response.json(settingsVersionBody({ clientSpecifiedPayloadChecksum: undefined })),
    () => Response.json(settingsVersionBody({ state: "DISABLED" })),
    () => Response.json(settingsVersionBody({ payload: { data: "c2VjcmV0" } })),
    () => Response.json(databaseVersionBody()),
    () => Response.json(deploymentVersionBody()),
    () => Response.json(settingsVersionBody({}, desiredFor(43))),
    () => new Response(null, { status: 404 }),
    () => { throw new Error("synthetic transport failure"); },
  ]) {
    const fake = settingsSandbox({ numbered });
    assert.deepEqual(await write(fake), { state: "refused", reason: "write-unconfirmed" });
    assert.deepEqual(fake.events, ["empty-check", "authorize", "add-version", "re-read", "verified-number"]);
  }
});
