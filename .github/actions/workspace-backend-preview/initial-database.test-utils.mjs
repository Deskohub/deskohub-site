// Wrap a single synthetic PR's transport. Keep all connection material out
// of the simulated infrastructure provider's call and write logs.
import { previewSandboxProjectNumber } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { neonProject } from "./provider-inventory.test-utils.mjs";

export const initialVersionTime = "2026-12-15T10:38:00Z";

export function initialDatabaseFixture(desired, request, onEvent = () => {}) {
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
  return { request: intercept, events };
}
