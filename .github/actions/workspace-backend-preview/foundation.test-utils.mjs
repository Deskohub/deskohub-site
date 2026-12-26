import { foundationGrantRows } from "./foundation-grants.test-utils.mjs";
import { accountFor, principalIndex, rowFor as accountRowFor } from "./account.test-utils.mjs";
import { previewStateKey } from "./preview-state.mjs";
import { previewAccountStateKey } from "./account-inventory.mjs";
import { previewAccountLogicalIds } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { accessToken, now, queueName, sandbox } from "./queue.test-utils.mjs";

const deploySecret = (sandbox, desired, logicalId, purpose) => {
  const { state, project, region } = desired.resources;
  const key = previewStateKey(state.stage, logicalId);
  const secretId = `${desired.environment_id}-${purpose}`;
  const name = `projects/${project}/secrets/${secretId}`;
  const replication = { userManaged: { replicas: [{ location: region }] } };
  const live = {
    name, replication, createTime: "2026-11-30T00:00:00Z", etag: '"container-etag"',
    labels: {
      "alchemy-stack": state.stack.toLowerCase(), "alchemy-stage": state.stage,
      "alchemy-id": logicalId.toLowerCase(),
    },
  };
  const row = {
    kind: "resource", resourceType: "GCP.SecretManager.Secret",
    logicalId, fqn: logicalId, status: "created", bindings: [],
    props: { secretId, replication: structuredClone(replication) },
    attr: {
      ...structuredClone(live), project, secretId, labels: {}, annotations: {}, topics: [], versionAliases: {},
    },
  };
  sandbox.putObject(key, row);
  return { key, live, row, reads: [] };
};

// Common to the first draining declaration and both kinds of serving rollout.
export const deployFoundationResources = (queues, desired) => {
  queues.deploy(desired);
  const accounts = new Map();
  for (const role of Object.keys(previewAccountLogicalIds)) {
    const index = principalIndex(desired, role);
    const live = accountFor(desired, role, index);
    const row = accountRowFor(desired, role, index);
    const key = previewAccountStateKey(desired.environment_id, role);
    queues.putObject(key, row);
    accounts.set(live.name, { key, row, live });
  }
  const secret = deploySecret(queues, desired, "PreviewEnvironmentDatabaseSecret", "database");
  const settings = deploySecret(queues, desired, "PreviewEnvironmentSettingsSecret", "settings");
  const foundation = new Map();
  for (const [logicalId, row] of foundationGrantRows(desired)) {
    const key = previewStateKey(desired.environment_id, logicalId);
    queues.putObject(key, row);
    foundation.set(logicalId, { key, row });
  }
  const accessPolicy = {
    etag: "private-policy-etag",
    bindings: [{
      role: "roles/secretmanager.secretAccessor",
      members: ["api", "worker"].map(role => "serviceAccount:" + desired.resources.service_accounts[role]),
    }],
  };
  const settingsPolicy = { ...structuredClone(accessPolicy), etag: "BAUG" };
  return { accounts, secret, foundation, accessPolicy, settings, settingsPolicy };
};

/** One shared sandbox. A same-head sibling's resources appear in every project listing. */
export const foundationSandbox = () => {
  const queues = sandbox();
  const accounts = new Map();
  const secrets = new Map();
  const services = [];
  const revisions = [];
  const projectPolicy = { version: 1, etag: "AQI=", bindings: [] };
  const calls = [];
  const hooks = [];
  const handle = (url, init) => {
    const name = decodeURIComponent(url.pathname.slice("/v1/".length));
    if (url.hostname === "iam.googleapis.com" && init.method === "GET") {
      if (name.endsWith("/serviceAccounts")) {
        return Response.json({ accounts: [...accounts.values()].map(({ live }) => live) });
      }
      return Response.json(accounts.get(name)?.live ?? {});
    }
    if (url.hostname === "secretmanager.googleapis.com" && init.method === "GET") {
      if (name.endsWith("/secrets")) return Response.json({
        secrets: [...secrets.keys()].map((name) => ({ name })),
      });
      if (name.endsWith("/versions")) return Response.json(
        secrets.get(name.slice(0, -"/versions".length))?.versions ?? { unexpected: true }
      );
      if (name.endsWith(":getIamPolicy")) return Response.json(
        secrets.get(name.slice(0, -":getIamPolicy".length))?.accessPolicy ?? {}
      );
      return Response.json(secrets.get(name)?.secret.live ?? {});
    }
    if (url.hostname === "cloudresourcemanager.googleapis.com" && init.method === "POST") {
      return Response.json(projectPolicy);
    }
    if (url.hostname === "run.googleapis.com" && init.method === "GET") {
      if (name.endsWith("/services")) return Response.json({ services });
      if (name.endsWith("/revisions")) return Response.json({ revisions });
    }
    return queues.request(url.href, init);
  };
  const request = async (input, init) => {
    const url = new URL(input);
    calls.push({ url, init });
    const answer = await handle(url, init);
    for (const hook of hooks) {
      const replacement = await hook(url, init);
      if (replacement instanceof Response) return replacement;
    }
    return answer;
  };
  const deploy = (desired) => {
    const deployment = deployFoundationResources(queues, desired);
    const { secret, accessPolicy, settings, settingsPolicy } = deployment;
    const versions = {};
    const settingsVersions = {};
    for (const [name, account] of deployment.accounts) {
      accounts.set(name, account);
      const email = account.live.email;
      queues.invokerPolicies.set(email, { ...queues.invokerPolicies.get(email), etag: "AgME" });
    }
    for (const topic of Object.keys(desired.resources.queues)) {
      queues.queuePolicies.get(queueName(desired, topic)).bindings = [];
    }
    secrets.set(secret.live.name, { secret, accessPolicy, versions });
    secrets.set(settings.live.name, { secret: settings, accessPolicy: settingsPolicy, versions: settingsVersions });
    const prefix = desired.resources.state.stack + "/" + desired.environment_id + "/";
    const receipt = Object.fromEntries([...queues.objects.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([, { body, generation }]) => [body.logicalId, generation]));
    const options = { accessToken, desired, now, request, receipt };
    return { ...deployment, versions, settingsVersions, options, receipt };
  };
  return { deploy, request, queues, accounts, secrets, services, revisions, calls, projectPolicy, hooks };
};
