import assert from "node:assert/strict";
import { recordedRequests } from "./request-history.test-utils.mjs";
import {
  previewEnvironmentState,
  previewSandboxProject,
  previewSandboxProjectNumber,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { accountFor } from "../../../../.github/actions/workspace-backend-preview/account.test-utils.mjs";
import { foundationSandbox } from "../../../../.github/actions/workspace-backend-preview/foundation.test-utils.mjs";
import { firstRollout } from "../../../../.github/actions/workspace-backend-preview/provider-inventory.test-utils.mjs";
import { previewStagePrefix } from "../../../../.github/actions/workspace-backend-preview/preview-state.mjs";
import { setupResponse } from "../../../../.github/actions/workspace-backend-preview/sandbox-setup.test-utils.mjs";
import { syntheticStorage } from "./preview-registry-state.test-utils.ts";

const missing = () => Response.json({ error: { code: 404, status: "NOT_FOUND" } }, { status: 404 });
const conflict = () => Response.json({ error: { code: 409, status: "ALREADY_EXISTS" } }, { status: 409 });
const freshPolicy = () => ({ version: 1, etag: "AQI=", bindings: [] });
const selectedKey = (url) =>
  url.searchParams.get("prefix") ??
  url.searchParams.get("name") ??
  decodeURIComponent(url.pathname.split("/o/")[1] ?? "");
const keyOf = (path) => decodeURIComponent(path).replace(/^\/v[12]\//, "");

// The simulated Google resources change only after a real Alchemy provider
// sends an accepted mutation. Inventory reads the same live objects and
// the exact JSON Alchemy wrote to the synthetic state bucket.
export const foundationProvider = ({ recordCalls = true } = {}) => {
  const storage = syntheticStorage(previewEnvironmentState.bucket, { recordCalls });
  const sandbox = foundationSandbox();
  const calls = recordCalls ? [] : undefined;
  const writes = [];
  let totalCalls = 0;
  const resources = new Map();
  let revision = 0;
  const numbered = (name) =>
    name.replace(
      "projects/" + previewSandboxProject + "/secrets/",
      "projects/" + previewSandboxProjectNumber + "/secrets/"
    );
  const policyFor = (name) =>
    sandbox.secrets.get(numbered(name))?.accessPolicy ??
    sandbox.queues.queuePolicies.get(name) ??
    sandbox.queues.invokerPolicies.get(name.split("/serviceAccounts/")[1]);
  const respond = (url, method, body, desired) => {
    const { hostname, pathname } = url;
    const name = keyOf(pathname);
    if (hostname === "run.googleapis.com" && name.includes("/services/") && !name.endsWith("/revisions"))
      return missing();
    if (name.endsWith("/versions")) {
      const current = sandbox.secrets.get(numbered(name.slice(0, -"/versions".length)));
      return current ? Response.json(current.versions) : missing();
    }
    if (name.endsWith(":setIamPolicy")) {
      const policy = policyFor(name.split(":")[0]);
      const { policy: next } = JSON.parse(body);
      if (!policy || next.etag !== policy.etag) return conflict();
      Object.assign(policy, next, { etag: Buffer.from("policy-" + ++revision).toString("base64") });
      return Response.json(policy);
    }
    if (method === "POST" && name.endsWith("/serviceAccounts")) {
      const { accountId, serviceAccount } = JSON.parse(body);
      const roles = Object.keys(desired.resources.service_accounts);
      const index = roles.findIndex(
        (role) => desired.resources.service_accounts[role].split("@")[0] === accountId
      );
      assert.notEqual(index, -1);
      const live = accountFor(desired, roles[index], Number(desired.resources.pr_number) * 10 + index);
      assert.equal(serviceAccount.description, live.description);
      if (resources.has(live.name)) return conflict();
      resources.set(live.name, live);
      sandbox.accounts.set(live.name, { live });
      sandbox.queues.invokerPolicies.set(live.email, freshPolicy());
      return Response.json(live);
    }
    if (method === "POST" && name.endsWith("/secrets")) {
      const fullName =
        "projects/" + previewSandboxProjectNumber + "/secrets/" + url.searchParams.get("secretId");
      if (resources.has(fullName)) return conflict();
      const live = {
        ...JSON.parse(body),
        name: fullName,
        createTime: "2026-11-30T00:00:00Z",
        etag: '"container-etag"',
      };
      resources.set(fullName, live);
      resources.set(name + "/" + url.searchParams.get("secretId"), live);
      sandbox.secrets.set(fullName, { secret: { live }, accessPolicy: freshPolicy(), versions: {} });
      return Response.json(live);
    }
    if (method === "POST" && name.endsWith("/queues")) {
      const live = {
        ...JSON.parse(body),
        rateLimits: { maxDispatchesPerSecond: 500, maxConcurrentDispatches: 1000, maxBurstSize: 100 },
        state: "RUNNING",
      };
      if (resources.has(live.name)) return conflict();
      resources.set(live.name, live);
      sandbox.queues.queues.set(live.name, live);
      sandbox.queues.queuePolicies.set(live.name, freshPolicy());
      return Response.json(live);
    }
    if (
      method === "GET" &&
      url.search === "" &&
      !name.includes(":") &&
      (name.includes("/serviceAccounts/") ||
        name.includes("/secrets/") ||
        (name.includes("/queues/") && !name.endsWith("/tasks")))
    ) {
      return resources.has(name) ? Response.json(resources.get(name)) : missing();
    }
    if (name.endsWith(":getIamPolicy") && hostname !== "cloudtasks.googleapis.com") {
      const policy = policyFor(name.split(":")[0]);
      return policy ? Response.json(policy) : missing();
    }
  };

  const forBuild = (run, fault = () => {}, after = () => {}) => {
    const { desired } = run;
    const number = Number(desired.resources.pr_number);
    const original = run.options.request;
    const prefix = previewStagePrefix(desired.environment_id);
    const request = async (input, init) => {
      const url = new URL(input);
      const { pathname, hostname } = url;
      const method = init.method ?? "GET";
      const call = { url, method, body: init.body, number };
      totalCalls += 1;
      calls?.push(call);
      const stage =
        hostname === "storage.googleapis.com" &&
        selectedKey(url).startsWith(previewEnvironmentState.stack + "/");
      const resource =
        !pathname.includes("/workloadIdentityPools") &&
        ["cloudtasks", "iam", "secretmanager", "run"].some(
          (service) => hostname === service + ".googleapis.com"
        );
      if (resource && method !== "GET" && !pathname.endsWith(":getIamPolicy")) writes.push(call);
      if (stage) assert.ok(selectedKey(url).startsWith(prefix));
      const failed = await fault(call, run);
      if (failed) return failed;
      let answer = setupResponse(url, method);
      if (!answer) {
        if (stage) answer = await storage.request(input, init);
        else if (resource)
          answer = respond(url, method, init.body, desired) ?? (await sandbox.request(input, init));
        else answer = await original(input, init);
      }
      return (await after(call, run)) ?? answer;
    };
    return { ...run, options: { ...run.options, request }, prefix };
  };
  const callCount = () => totalCalls;
  const forPr = (suite, number, fault, after) => forBuild(firstRollout(suite, number), fault, after);
  return {
    storage, sandbox, writes, callCount, resources, forBuild, forPr,
    get calls() { return recordedRequests(calls); },
  };
};
