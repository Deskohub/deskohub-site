// Wrap a single synthetic PR's transport. Keep all connection material out
// of the simulated infrastructure provider's call and write logs.
import { decodePreviewApplicationSettings } from "../../../packages/workspace-cloud-run/src/preview-application-settings.mjs";
import { crc32c } from "../../../packages/workspace-cloud-run/src/crc32c.mjs";
import { previewSandboxProjectNumber } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { neonProject } from "./provider-inventory.test-utils.mjs";

export const initialVersionTime = "2026-12-15T10:38:00Z";

// A value exists only while the matching container remains in the synthetic
// provider. Controllers see only version metadata. No value enters call logs.
const settingsValues = new WeakMap();

export function installedSettingsValue(container, account) {
  const installation = settingsValues.get(container);
  if (!installation || !installation.accounts.includes(account) ||
      !container.accessPolicy.bindings?.some(binding =>
        binding.role === "roles/secretmanager.secretAccessor" && !binding.condition &&
        binding.members.includes("serviceAccount:" + account))) return;
  const [version] = container.versions.versions ?? [];
  if (container.versions.versions?.length !== 1 || version?.state !== "ENABLED" ||
      version.name !== installation.name || version.etag !== installation.etag) return;
  return new TextDecoder().decode(installation.bytes);
}

export function forgetSettingsValue(container) {
  settingsValues.get(container)?.bytes.fill(0);
  settingsValues.delete(container);
}

export function initialDatabaseFixture(desired, request, onEvent = () => {}, secrets) {
  const { project, pr_number: pr } = desired.resources;
  const branch = "br-pr-" + pr;
  const writer = "ep-pr-" + pr;
  const secret = desired.environment_id + "-database";
  const name = "projects/" + previewSandboxProjectNumber + "/secrets/" + secret + "/versions/1";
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
      const { payload } = JSON.parse(new TextDecoder().decode(init.body));
      const bytes = Buffer.from(payload.data, "base64");
      if (bytes.toString("base64") !== payload.data || String(crc32c(bytes)) !== payload.dataCrc32c ||
          !decodePreviewApplicationSettings(bytes.toString("utf8"), desired.environment_id)) {
        bytes.fill(0);
        return Response.json({}, {status:400});
      }
      installed = true;
      if (parent) {
        const { api, worker } = desired.resources.service_accounts;
        parent.versions.versions = [settings];
        settingsValues.set(parent, {bytes, name:settings.name, etag:settings.etag, accounts:[api, worker]});
      } else bytes.fill(0);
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
      if (url.pathname.endsWith(":addVersion")) {
        if (url.pathname !== path + ":addVersion" || init.method !== "POST" || created) {
          event("unexpected");
          return Response.json({}, { status: 409 });
        }
        const { payload } = JSON.parse(new TextDecoder().decode(init.body));
        if (payload.data !== Buffer.from(connection).toString("base64") || !payload.dataCrc32c) {
          return Response.json({}, { status: 400 });
        }
        created = true;
        return event("write") ?? Response.json(entry);
      }
      if (url.pathname === path + "/versions") {
        return event(created ? "listed" : "empty") ?? Response.json(created ? { versions: url.searchParams.has("fields") ? [{ name }] : [entry] } : {});
      }
      if (url.pathname === path + "/versions/1" && created) {
        return event("metadata") ?? Response.json(entry);
      }
    }
    return request(input, init);
  };
  return { request: intercept, events, settingsEvents };
}
