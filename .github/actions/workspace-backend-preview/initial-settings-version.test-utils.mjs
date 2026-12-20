// Synthetic Secret Manager fixtures for offline settings-secret tests.
// Every token, identifier and reply here is synthetic; nothing reaches Google.
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { crc32c } from "../../../packages/workspace-cloud-run/src/crc32c.mjs";
import {
  decodePreviewApplicationSettings,
  previewApplicationSettingsVariable,
} from "../../../packages/workspace-cloud-run/src/preview-application-settings.mjs";
import {
  desiredPreviewEnvironment,
  previewDeploymentSecret,
  previewEnvironmentSecretId,
  previewSandboxProject,
  previewSandboxProjectNumber,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";

export const repositoryId = 1015951989;
export const project = previewSandboxProject;
export const projectNumber = previewSandboxProjectNumber;
export const accessToken = "stub-settings-access-token";
export const createTime = "2026-12-15T10:31:02.123456789Z";
export const etag = '"16a1b2c3d4e5f6"';
export const policyEtag = "BwYsyntheticSettings0=";
export const deploymentId = "dpl_settings42";

export const desiredFor = (pr, overrides = {}) =>
  desiredPreviewEnvironment({
    repository_id: repositoryId,
    pr_number: pr,
    head_sha: "a".repeat(40),
    head_ref: `feat/pr-${pr}`,
    ...overrides,
  });

export const desired = desiredFor(42);

export const settingsSecretId = (environment = desired) =>
  previewEnvironmentSecretId(environment.environment_id, "settings");

export const databaseSecretId = (environment = desired) =>
  previewEnvironmentSecretId(environment.environment_id, "database");

export const deploymentSecretId = (environment = desired, id = deploymentId) =>
  previewDeploymentSecret(environment.environment_id, id).secretId;

export const secretUrl = (secretId) =>
  `https://secretmanager.googleapis.com/v1/projects/${project}/secrets/${secretId}`;

export const settingsSecretUrl = (environment = desired) =>
  secretUrl(settingsSecretId(environment));

export const emptyListingUrl = (environment = desired) =>
  `${settingsSecretUrl(environment)}/versions?pageSize=1&fields=versions%28name%29%2CnextPageToken`;

export const initialListingUrl = (environment = desired) =>
  `${settingsSecretUrl(environment)}/versions?pageSize=2`;

export const versionOneUrl = (environment = desired) =>
  `${settingsSecretUrl(environment)}/versions/1`;

export const addVersionUrl = (environment = desired) =>
  `${settingsSecretUrl(environment)}:addVersion`;

export const policyUrl = (environment = desired) =>
  `${settingsSecretUrl(environment)}:getIamPolicy?options.requestedPolicyVersion=3`;

export const versionBodyForSecret = (
  secretId,
  overrides = {},
  version = "1",
  parent = projectNumber
) => ({
  name: `projects/${parent}/secrets/${secretId}/versions/${version}`,
  createTime,
  state: "ENABLED",
  replicationStatus: { userManaged: { replicas: [{ location: "europe-west1" }] } },
  etag,
  clientSpecifiedPayloadChecksum: true,
  ...overrides,
});

export const settingsVersionBody = (
  overrides = {},
  environment = desired,
  version = "1",
  parent = projectNumber
) => versionBodyForSecret(settingsSecretId(environment), overrides, version, parent);

export const databaseVersionBody = (
  overrides = {},
  environment = desired,
  version = "1",
  parent = projectNumber
) => versionBodyForSecret(databaseSecretId(environment), overrides, version, parent);

export const deploymentVersionBody = (
  overrides = {},
  environment = desired,
  id = deploymentId,
  version = "1",
  parent = projectNumber
) => versionBodyForSecret(deploymentSecretId(environment, id), overrides, version, parent);

export const memberOf = (environment, account) =>
  `serviceAccount:${environment.resources.service_accounts[account]}`;

export const settingsAccessBinding = (environment = desired, overrides = {}) => ({
  role: "roles/secretmanager.secretAccessor",
  members: [memberOf(environment, "api"), memberOf(environment, "worker")],
  ...overrides,
});

export const settingsPolicyBody = (overrides = {}, environment = desired) => ({
  version: 1,
  etag: policyEtag,
  bindings: [settingsAccessBinding(environment)],
  ...overrides,
});

/**
 * In-memory Secret Manager simulator scoped to one PR's settings secret.
 * Records copies of request bodies before caller erasure while retaining a
 * reference to the sent `Uint8Array` so tests can verify post-exit zeroing.
 */
export const settingsSandbox = (routes = {}, environment = desired) => {
  const calls = [];
  const events = [];
  let stored = [];
  const emptyUrl = emptyListingUrl(environment);
  const addUrl = addVersionUrl(environment);
  const listUrl = initialListingUrl(environment);
  const pointUrl = versionOneUrl(environment);
  const iamUrl = policyUrl(environment);

  const request = async (input, init) => {
    calls.push({
      input,
      init,
      body: init?.body instanceof Uint8Array ? new Uint8Array(init.body) : init?.body,
      sent: init?.body,
    });
    if (typeof input === "string" && input.includes(":access")) {
      events.push("forbidden-access");
      throw new Error("forbidden payload access");
    }
    if (input === emptyUrl) {
      events.push("empty-check");
      return routes.empty
        ? routes.empty(stored)
        : Response.json(stored.length ? { versions: stored.map(({ name }) => ({ name })) } : {});
    }
    if (input === addUrl && init?.method === "POST") {
      events.push("add-version");
      const version = settingsVersionBody({}, environment, String(stored.length + 1));
      stored = [...stored, version];
      return routes.write ? routes.write(version) : Response.json(version);
    }
    if (input === pointUrl) {
      events.push("verified-number");
      return routes.numbered ? routes.numbered(stored[0]) : Response.json(stored[0]);
    }
    if (input === listUrl) {
      events.push("re-read");
      return routes.reread ? routes.reread(stored) : Response.json({ versions: stored });
    }
    if (input === iamUrl) {
      events.push("policy-read");
      return routes.policy ? routes.policy() : Response.json(settingsPolicyBody({}, environment));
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

/**
 * Decodes a recorded `:addVersion` request body and verifies its structure and
 * CRC-32C checksum without ever logging or echoing the secret value.
 */
export const inspectPostedSettingsBody = (bodyCopy) => {
  assert.ok(bodyCopy instanceof Uint8Array);
  const envelope = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bodyCopy));
  assert.deepEqual(Object.keys(envelope), ["payload"]);
  assert.deepEqual(Object.keys(envelope.payload), ["data", "dataCrc32c"]);
  assert.equal(typeof envelope.payload.data, "string");
  assert.equal(typeof envelope.payload.dataCrc32c, "string");
  assert.match(envelope.payload.dataCrc32c, /^[0-9]+$/);
  const rawBytes = new Uint8Array(Buffer.from(envelope.payload.data, "base64"));
  const checksum = crc32c(rawBytes);
  assert.equal(envelope.payload.dataCrc32c, String(checksum));
  assert.ok(Number(envelope.payload.dataCrc32c) <= 0xffffffff);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
  return {
    base64: envelope.payload.data,
    dataCrc32c: envelope.payload.dataCrc32c,
    byteLength: rawBytes.byteLength,
    text,
  };
};

export { previewApplicationSettingsVariable };

const expectedSettingsKeys = [
  "ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID",
  "ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1",
  "BETTER_AUTH_SECRETS",
  "CHECKOUT_PAY_STATE_KEYS",
  "RESERVATION_ACCESS_TOKEN_SECRET",
];

const assertCanonical32ByteSecret = (raw) => {
  assert.equal(/^[A-Za-z0-9_-]{43}$/.test(raw), true, "expected canonical 43-char base64url secret");
  const decoded = Buffer.from(raw, "base64url");
  assert.equal(decoded.byteLength, 32, "expected 32 bytes of entropy");
  assert.equal(decoded.toString("base64url"), raw, "expected canonical unpadded base64url");
  assert.ok(new Set(raw).size >= 8, "expected non-degenerate character diversity");
  decoded.fill(0);
};

/**
 * Verifies the canonical versioned PR application settings JSON contract for
 * `environment` without embedding secret values in assertion messages.
 */
export const assertValidGeneratedSettingsPayload = (text, environment = desired) => {
  assert.equal(typeof text, "string");
  assert.equal(Buffer.byteLength(text, "utf8"), text.length, "expected ASCII canonical JSON");
  assert.ok(text.length > 0 && text.length <= 1024, "expected bounded canonical JSON payload");
  assert.equal(text.trim(), text, "expected no surrounding whitespace");
  assert.equal(/^1:[A-Za-z0-9_-]{43}$/.test(text), false, "expected versioned settings JSON, not legacy single secret");

  const parsed = JSON.parse(text);
  assert.deepEqual(Object.keys(parsed), ["schema", "environment_id", "settings"]);
  assert.equal(parsed.schema, "workspace-preview-application-settings/v1");
  assert.equal(parsed.environment_id, environment.environment_id);
  assert.deepEqual(Object.keys(parsed.settings), expectedSettingsKeys);

  const decoded = decodePreviewApplicationSettings(text, environment.environment_id);
  assert.ok(decoded, "expected payload to decode for its canonical environment_id");
  assert.equal(Object.isFrozen(decoded), true, "expected frozen decoded settings mapping");
  assert.deepEqual(Object.keys(decoded), expectedSettingsKeys);

  const siblingPr = environment.resources.pr_number === "43" ? 42 : 43;
  assert.equal(
    decodePreviewApplicationSettings(text, desiredFor(siblingPr).environment_id),
    undefined,
    "expected payload to reject sibling PR environment_id"
  );

  assert.equal(decoded.ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID, "PREVIEW_V1");
  assert.equal(decoded.BETTER_AUTH_SECRETS.startsWith("1:"), true, "expected BETTER_AUTH_SECRETS 1: prefix");
  assert.equal(decoded.BETTER_AUTH_SECRETS.includes(","), false, "expected single BETTER_AUTH_SECRETS entry");
  assert.equal(decoded.CHECKOUT_PAY_STATE_KEYS.startsWith("v1:"), true, "expected CHECKOUT_PAY_STATE_KEYS v1: prefix");
  assert.equal(decoded.CHECKOUT_PAY_STATE_KEYS.includes(","), false, "expected single CHECKOUT_PAY_STATE_KEYS entry");

  const rawSecrets = [
    decoded.BETTER_AUTH_SECRETS.slice(2),
    decoded.CHECKOUT_PAY_STATE_KEYS.slice(3),
    decoded.ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1,
    decoded.RESERVATION_ACCESS_TOKEN_SECRET,
  ];
  for (const raw of rawSecrets) {
    assertCanonical32ByteSecret(raw);
  }
  assert.equal(new Set(rawSecrets).size, 4, "expected 4 distinct independent secrets");
  return { decoded, rawSecrets };
};

/** Runs `fn` with `globalThis.fetch` poisoned and console logging trapped. */
export const withOfflineGuards = async (fn) => {
  const originalFetch = globalThis.fetch;
  const consoleMethods = ["log", "info", "warn", "error", "debug", "trace", "dir"];
  const originals = new Map();
  const logged = [];
  for (const method of consoleMethods) {
    originals.set(method, console[method]);
    console[method] = (...args) => {
      logged.push({ method, count: args.length });
    };
  }
  globalThis.fetch = () => {
    throw new Error("global fetch must never be called");
  };
  try {
    const result = await fn();
    return { result, logged };
  } finally {
    globalThis.fetch = originalFetch;
    for (const [method, original] of originals) {
      console[method] = original;
    }
  }
};
