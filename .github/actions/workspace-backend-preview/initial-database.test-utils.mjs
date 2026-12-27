// Wrap a single synthetic PR's transport. Keep all connection material out
// of the simulated infrastructure provider's call and write logs.
import { decodePreviewApplicationSettings } from "../../../packages/workspace-cloud-run/src/preview-application-settings.mjs";
import { crc32c } from "../../../packages/workspace-cloud-run/src/crc32c.mjs";
import { previewSandboxProjectNumber } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { neonProject } from "./provider-inventory.test-utils.mjs";
import { databaseSecretScope, settingsSecretScope, verifiedInitialVersion } from "./secret-version.mjs";

export const initialVersionTime = "2026-12-15T10:38:00Z";

// A value exists only while the matching container remains in the synthetic
// provider. Controllers see only version metadata. No value enters call logs.
const databaseValues = new WeakMap();
const settingsValues = new WeakMap();

function readInstalledValue(values, container, account) {
  const installation = values.get(container);
  if (!installation || typeof account !== "string" || !installation.accounts.includes(account)) return;
  const bindings = container.accessPolicy?.bindings;
  if (!Array.isArray(bindings) || !bindings.some(binding =>
    binding?.role === "roles/secretmanager.secretAccessor" && !binding.condition &&
    Array.isArray(binding.members) && binding.members.includes("serviceAccount:" + account))) return;
  const versions = container.versions?.versions;
  if (!Array.isArray(versions) || versions.length !== 1) return;
  const [version] = versions;
  const verified = verifiedInitialVersion(version, installation.scope);
  if (!verified || version.name !== installation.name ||
      verified.etag !== installation.etag || verified.createTime !== installation.createTime) return;
  return new TextDecoder().decode(installation.bytes);
}

function forgetInstalledValue(values, container) {
  values.get(container)?.bytes.fill(0);
  values.delete(container);
}

function decodeAddVersionPayload(body) {
  try {
    const { payload } = JSON.parse(new TextDecoder().decode(body));
    if (typeof payload?.data !== "string" || typeof payload?.dataCrc32c !== "string") return;
    const bytes = Buffer.from(payload.data, "base64");
    if (bytes.toString("base64") !== payload.data || String(crc32c(bytes)) !== payload.dataCrc32c) {
      bytes.fill(0);
      return;
    }
    return { bytes, data: payload.data };
  } catch {
    return;
  }
}

function installValue(values, parent, bytes, version, scope) {
  if (!parent || !scope) {
    bytes.fill(0);
    return;
  }
  const { api, worker } = scope.canonical.resources.service_accounts;
  parent.versions.versions = [version];
  values.set(parent, {
    bytes, scope, name: version.name, createTime: version.createTime, etag: version.etag, accounts: [api, worker],
  });
}

export function installedDatabaseValue(container, account) {
  return readInstalledValue(databaseValues, container, account);
}

export function forgetDatabaseValue(container) {
  forgetInstalledValue(databaseValues, container);
}

export function installedSettingsValue(container, account) {
  return readInstalledValue(settingsValues, container, account);
}

export function forgetSettingsValue(container) {
  forgetInstalledValue(settingsValues, container);
}

export function initialDatabaseFixture(desired, request, onEvent = () => {}, secrets) {
  const { project, pr_number: pr } = desired.resources;
  const branch = "br-pr-" + pr;
  const writer = "ep-pr-" + pr;
  const secret = desired.environment_id + "-database";
  const databaseName = "projects/" + previewSandboxProjectNumber + "/secrets/" + secret;
  const name = databaseName + "/versions/1";
  const path = "/v1/projects/" + project + "/secrets/" + secret;
  const pooled = writer + "-pooler.eu-central-1.aws.neon.tech";
  const connection = "postgresql://neondb_owner:fixture-" + pr + "@" + pooled + "/neondb?sslmode=require";
  const entry = {
    name, createTime: initialVersionTime, state: "ENABLED",
    replicationStatus: { userManaged: { replicas: [{ location: "europe-west1" }] } },
    etag: '"version-one"', clientSpecifiedPayloadChecksum: true,
  };
  const settingsId = desired.environment_id + "-settings";
  const settingsPath = "/v1/projects/" + project + "/secrets/" + settingsId;
  const settingsName = "projects/" + previewSandboxProjectNumber + "/secrets/" + settingsId;
  const settings = { ...structuredClone(entry), name: settingsName + "/versions/1", etag: '"settings-version"' };
  const settingsEvents = [];
  let installed = false;
  const observeSettings = (kind) => {
    settingsEvents.push(kind);
    return onEvent("settings-" + kind, settings);
  };
  const settingsRequest = (url, init) => {
    const parent = secrets?.get(settingsName);
    if (secrets && !parent) return Response.json({}, {status:404});
    const versions = parent ? parent.versions.versions : installed ? [settings] : undefined;
    if (url.pathname === settingsPath + ":addVersion") {
      if (init.method !== "POST" || installed || versions?.length) return Response.json({}, {status:409});
      const decoded = decodeAddVersionPayload(init.body);
      if (!decoded || !decodePreviewApplicationSettings(decoded.bytes.toString("utf8"), desired.environment_id)) {
        decoded?.bytes.fill(0);
        return Response.json({}, {status:400});
      }
      installed = true;
      installValue(settingsValues, parent, decoded.bytes, settings, settingsSecretScope(desired));
      return observeSettings("write") ?? Response.json(settings);
    }
    if (init.method !== "GET") return Response.json({}, {status:405});
    if (url.pathname === settingsPath + "/versions") {
      return observeSettings(versions?.length ? "listed" : "empty") ?? Response.json(versions ? {versions} : {});
    }
    return versions?.length
      ? observeSettings("metadata") ?? Response.json(versions[0])
      : Response.json({}, {status:404});
  };
  const events = [];
  let created = false;
  const event = (kind) => {
    events.push(kind);
    return onEvent(kind, entry);
  };
  const databaseRequest = (url, init) => {
    const parent = secrets?.get(databaseName);
    if (secrets && !parent) return Response.json({}, { status: 404 });
    const versions = parent ? parent.versions.versions : created ? [entry] : undefined;
    if (url.pathname === path + ":addVersion") {
      if (init.method !== "POST" || created || versions?.length) {
        event("unexpected");
        return Response.json({}, { status: 409 });
      }
      const decoded = decodeAddVersionPayload(init.body);
      if (!decoded || decoded.data !== Buffer.from(connection).toString("base64")) {
        decoded?.bytes.fill(0);
        return Response.json({}, { status: 400 });
      }
      created = true;
      installValue(databaseValues, parent, decoded.bytes, entry, databaseSecretScope(desired));
      return event("write") ?? Response.json(entry);
    }
    if (init.method !== "GET") return Response.json({}, { status: 405 });
    if (url.pathname === path + "/versions") {
      const hasVersions = Boolean(versions?.length);
      return event(hasVersions ? "listed" : "empty") ?? Response.json(
        hasVersions
          ? { versions: url.searchParams.has("fields") ? versions.map(({ name: versionName }) => ({ name: versionName })) : versions }
          : {}
      );
    }
    return versions?.length
      ? event("metadata") ?? Response.json(versions[0])
      : Response.json({}, { status: 404 });
  };
  const intercept = async (input, init) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/connection_uri")) {
      if (init.method !== "GET" || url.origin !== "https://console.neon.tech" ||
          url.pathname !== "/api/v2/projects/" + neonProject + "/connection_uri" ||
          url.searchParams.get("branch_id") !== branch || url.searchParams.get("endpoint_id") !== writer) {
        return Response.json({}, { status: 400 });
      }
      return event("connection") ?? Response.json({ uri: connection });
    }
    if (url.hostname === "secretmanager.googleapis.com") {
      if (url.pathname.endsWith(":access")) throw new Error("forbidden payload access");
      if ([":addVersion", "/versions", "/versions/1"].some(suffix => url.pathname === settingsPath + suffix)) {
        return settingsRequest(url, init);
      }
      if ([":addVersion", "/versions", "/versions/1"].some(suffix => url.pathname === path + suffix)) {
        return databaseRequest(url, init);
      }
      if (url.pathname.endsWith(":addVersion")) {
        event("unexpected");
        return Response.json({}, { status: 409 });
      }
    }
    return request(input, init);
  };
  return { request: intercept, events, settingsEvents };
}
