import assert from "node:assert/strict";
import { previewAccountStateKey } from "./account-inventory.mjs";
import { accountFor, rowFor } from "./account.test-utils.mjs";
import { deploymentSecretWorld } from "./deployment-secret.test-utils.mjs";
import {
  accessToken,
  desiredFor,
  project,
  projectNumber,
  sandbox,
  stack as environmentStack,
} from "./secret-container.test-utils.mjs";

export const currentRecord = "dpl_syntheticRecord17";
export const oldRecord = "dpl_outgoing17";

export function recordStageWorld(deployments, pr = 17) {
  const desired = desiredFor(pr);
  const world = sandbox();
  world.deploy(desired);
  const records = [];
  const policies = new Map();
  const accounts = new Map();
  const secretNames = new Set([desired.environment_id + "-database", desired.environment_id + "-settings"]);
  const prefix =
    "DeskohubWorkspacePreviewRecord/" + desired.environment_id + "/";
  const env = environmentStack + "/" + desired.environment_id + "/";
  const accountKeys = {};
  const accountRows = {};
  const roles = Object.keys(desired.resources.service_accounts);
  for (const [index, role] of roles.entries()) {
    const row = rowFor(desired, role, index);
    const key = previewAccountStateKey(desired.environment_id, role);
    const account = accountFor(desired, role, index);
    accounts.set(account.email, account);
    accountKeys[role] = key;
    world.putObject(key, row);
    accountRows[role] = {
      generation: world.objects.get(key).generation,
      uniqueId: account.uniqueId,
    };
  }
  const generations = {};
  for (const { deploymentId, phase } of deployments) {
    const sample = deploymentSecretWorld({ pr, deploymentId, phase });
    records.push(sample);
    secretNames.add(sample.secretId);
    world.secrets.set(sample.secretId, sample.secret);
    policies.set(
      sample.url + ":getIamPolicy?options.requestedPolicyVersion=3",
      sample.policy
    );
    for (const [key, object] of sample.world.objects) {
      assert.ok(key.startsWith(prefix));
      world.putObject(key, object.body);
      generations[object.body.logicalId] = world.objects.get(key).generation;
    }
  }
  const calls = [];
  const hooks = [];
  const handle = (url, init) => {
    const path = url.origin + url.pathname;
    if (
      path ===
      "https://iam.googleapis.com/v1/projects/" + project + "/serviceAccounts"
    ) {
      const summary = Array.from(
        accounts.values(),
        ({ name, email, projectId }) => ({ name, email, projectId })
      );
      return Response.json({ accounts: summary });
    }
    if (
      path ===
      "https://secretmanager.googleapis.com/v1/projects/" + project + "/secrets"
    ) {
      return Response.json({
        secrets: Array.from(secretNames, (id) => ({
          name: "projects/" + projectNumber + "/secrets/" + id,
        })),
      });
    }
    if (
      url.origin === "https://iam.googleapis.com" &&
      url.pathname.startsWith("/v1/projects/" + project + "/serviceAccounts/")
    ) {
      const account = accounts.get(
        decodeURIComponent(url.pathname.split("/").at(-1))
      );
      return account
        ? Response.json(account)
        : Response.json({}, { status: 404 });
    }
    if (policies.has(url.href)) return Response.json(policies.get(url.href));
    return world.request(url.href, init);
  };
  const request = async (target, init) => {
    const url = new URL(target);
    calls.push({ url, init });
    let result = await handle(url, init);
    for (const hook of hooks) result = (await hook(url, result)) ?? result;
    return result;
  };
  const putLease = (
    prefix,
    token = "record-holder",
    expiresAt = Date.now() + 60_000
  ) => world.putObject(prefix + "__lease__.json", { token, expiresAt });
  return {
    world,
    records,
    accountRows,
    accountKeys,
    accounts,
    secretNames,
    generations,
    prefix,
    env,
    calls,
    hooks,
    putLease,
    input: { desired, deployments, accessToken, request },
  };
}
