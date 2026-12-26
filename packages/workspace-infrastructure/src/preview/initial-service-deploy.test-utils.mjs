import assert from "node:assert/strict";
import { extendFixture } from "./request-history.test-utils.mjs";
import { randomUUID } from "node:crypto";
import { previewSandboxProject } from "@deskohub/workspace-cloud-run/preview-environment";
import { initialDatabaseFixture } from "../../../../.github/actions/workspace-backend-preview/initial-database.test-utils.mjs";
import { firstRollout } from "../../../../.github/actions/workspace-backend-preview/provider-inventory.test-utils.mjs";
import { runtimeDelivery, serveFrontend } from "./preview-frontend.test-utils.ts";
import { foundationProvider } from "./foundation-deploy.test-utils.mjs";
import {
  syntheticDoneOperation,
  syntheticReadyService,
  syntheticRunningOperation,
} from "./preview-initial-services.test-utils.ts";

const missing = () => Response.json({ error: { code: 404, status: "NOT_FOUND" } }, { status: 404 });
const conflict = () =>
  Response.json({ error: { code: 409, status: "ALREADY_EXISTS" } }, { status: 409 });

// Extend the same synthetic sandbox that served the first real foundation
// apply. Service state and policies materialize only from provider requests.
export const initialServiceSandbox = (options) => {
  const foundation = foundationProvider(options);
  const running = new Map();
  const recordVersions = new Map();
  const operations = new Map();
  const respond = ({ url, method, body }) => {
    const { hostname, pathname } = url;
    if (hostname === "iam.googleapis.com" && pathname.startsWith("/v1/projects/-/serviceAccounts/")) {
      const account = foundation.resources.get(
        pathname.slice(4).replace("projects/-/", "projects/" + previewSandboxProject + "/"),
      );
      return account ? Response.json(account) : missing();
    }
    if (hostname !== "run.googleapis.com") return;
    const name = pathname.slice(4);
    if (method === "GET" && (name.endsWith("/services") || name.endsWith("/services/-/revisions"))) {
      const field = name.endsWith("/services") ? "service" : "revision";
      const items = Array.from(running.values(), (live) => {
        const { name, labels } = live[field];
        return { name, labels };
      });
      return Response.json({ [field + "s"]: items });
    }
    if (method === "POST" && name.endsWith("/services")) {
      const key = name + "/" + url.searchParams.get("serviceId");
      if (running.has(key)) return conflict();
      const contract = { readUrl: "https://run.googleapis.com/v2/" + key, body: JSON.parse(body) };
      const service = syntheticReadyService(contract);
      const operation = syntheticRunningOperation(contract);
      operations.set(operation.name, syntheticDoneOperation(contract));
      running.set(key, {
        service,
        revision: {
          ...service.template,
          uid: randomUUID(),
          etag: '"revision-' + randomUUID() + '"',
          service: key,
          name: service.latestReadyRevision,
          labels: service.template.labels,
          generation: "1",
          observedGeneration: "1",
          conditions: [
            { type: "Ready", state: "CONDITION_SUCCEEDED" },
            { type: "ContainerHealthy", state: "CONDITION_SUCCEEDED" },
          ],
        },
        policy: { etag: "AQI=", version: 1, bindings: [] },
      });
      return Response.json(operation);
    }
    if (name.includes("/operations/")) {
      return operations.has(name) ? Response.json(operations.get(name)) : missing();
    }
    const key = name.split(":")[0].split("/revisions/")[0];
    const current = running.get(key);
    if (!current) return;
    const { policy, revision, service } = current;
    if (name === key + ":setIamPolicy") {
      const next = JSON.parse(body).policy;
      if (next.etag !== policy.etag) return conflict();
      Object.assign(policy, next, { etag: next.bindings.length ? "AwQ=" : "BQY=" });
      return Response.json(policy);
    }
    assert.equal(method, "GET");
    if (name === key + ":getIamPolicy") return Response.json(policy);
    if (name === service.name) return Response.json(service);
    if (name === revision.name) return Response.json(revision);
    if (name === key + "/revisions") return Response.json({ revisions: [revision] });
    return missing();
  };
  const forBuild = (candidate, before = () => {}, after = () => {}) => {
    const run = foundation.forBuild(
      candidate,
      async (call, ctx) => {
        const fault = await before(call, ctx);
        if (fault) return fault;
        const response = respond(call);
        if (response) return (await after(call, ctx, response)) ?? response;
      },
      after,
    );
    const db = initialDatabaseFixture(run.desired, run.options.request, undefined, foundation.sandbox.secrets);
    const { project, region, services, pr_number } = run.desired.resources;
    const api = `projects/${project}/locations/${region}/services/${services.api}`;
    const probes = [];
    const runtime = runtimeDelivery(recordVersions);
    // The API exists only after the actual provider POST. Serve the
    // resulting revision, independently of the caller's expected binding.
    const probe = async (delivery, url, init) => {
      probes.push({ url, method: init.method, headers: Array.from(new Headers(init.headers).keys()),
        observedAt: foundation.callCount() });
      const { revision } = running.get(api);
      const frontend = serveFrontend(Number(pr_number), run.desired.version.head_sha, revision, undefined, delivery);
      try {
        return await frontend.sendFrontend(url, init);
      } finally {
        await frontend.dispose();
      }
    };
    const sendFrontend = (url,init) => probe(runtime,url,init);
    return { ...run, db, probes, runtime, probe, options: { ...run.options, request: db.request, sendFrontend, acceptRuntimeBinding: runtime.accept } };
  };
  const forPr = (suite, number, before, after) => forBuild(firstRollout(suite, number), before, after);
  return extendFixture(foundation, { running, operations, forPr, forBuild, recordVersions });
};
