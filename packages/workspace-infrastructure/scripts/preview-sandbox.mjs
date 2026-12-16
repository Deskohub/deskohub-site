// Manual operator command for the fixed, shared preview infrastructure. No
// workflow calls it. Run from reviewed main with a trusted local Google CLI.
// --check reads only. An independently approved --create can submit exactly
// one create and never updates a resource, grants access or applies a stack.
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  previewEnvironmentState, previewFrontendPool, previewFrontendProvider,
  previewSandboxProject as projectId, previewSandboxProjectNumber as projectNumber,
} from "../../workspace-cloud-run/src/preview-environment.mjs";
import {
  observePreviewFrontendFederation, previewFrontendPoolCreation, previewFrontendProviderCreation,
} from "../../../.github/actions/workspace-backend-preview/frontend-access.mjs";
import { accessTokenPattern, isObject, isString, refuse } from "../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import {
  observePreviewStateBucket, previewStateBucketCreation,
} from "../../../.github/actions/workspace-backend-preview/preview-state-bucket.mjs";
import { observeSandboxQueueEnqueuers } from "../../../.github/actions/workspace-backend-preview/project-grants.mjs";
import { readProviderJson, readResource } from "../../../.github/actions/workspace-backend-preview/provider-read.mjs";
import { runTool } from "../../../.github/actions/workspace-backend-preview/runner-tools.mjs";

const project = { name: `projects/${projectNumber}`, projectId, state: "ACTIVE" };
const projectUrl = `https://cloudresourcemanager.googleapis.com/v3/${project.name}?fields=name,projectId,state`;
const creates = {
  bucket: { key: "bucket", from: "absent", to: "present", describe: previewStateBucketCreation },
  pool: { key: "federation", from: "absent", to: "empty", describe: previewFrontendPoolCreation },
  provider: { key: "federation", from: "empty", to: "present", describe: previewFrontendProviderCreation },
};

const inspect = async (operator) => {
  const identity = await readResource(operator.request, operator.accessToken, projectUrl, { reason: "sandbox-project" });
  if (!isDeepStrictEqual(identity, project)) return refuse("sandbox-project");
  const [bucket, federation, projectEnqueuers] = await Promise.all([
    observePreviewStateBucket(operator),
    observePreviewFrontendFederation(operator),
    observeSandboxQueueEnqueuers(operator),
  ]);
  const resources = { bucket, federation, projectEnqueuers };
  if (Object.values(resources).includes("unknown") || projectEnqueuers !== "absent") return { state: "blocked", resources };
  const ready = [bucket, federation].every((state) => state === "present");
  return { state: ready ? "verified" : "missing", resources };
};

// Google returns the new bucket directly. The IAM API returns operations.
// Never follow an operation URL. Only a separate metadata read can verify a
// create. An asynchronous operation can be checked later with --check.
const receipt = (target, body) => {
  if (!isObject(body) || !isString(body.name) || Object.hasOwn(body, "error")) return "unknown";
  if (target === "bucket") {
    return body.name === previewEnvironmentState.bucket && body.projectNumber === projectNumber ? "done" : "unknown";
  }
  const parent = target === "pool" ? previewFrontendPool : previewFrontendProvider;
  const prefix = parent + "/operations/";
  if (!body.name.startsWith(prefix) || !/^[a-zA-Z0-9._-]{1,256}$/.test(body.name.slice(prefix.length))) return "unknown";
  if (body.done === true) return isObject(body.response) && body.response.name === parent ? "done" : "unknown";
  return (body.done === undefined || body.done === false) && body.response === undefined ? "pending" : "unknown";
};

const create = async (operator, target, before) => {
  const { key, from, to, describe } = creates[target];
  if (before[key] !== from) return refuse("not-missing");
  const { url, body } = describe();
  const reason = "create-unconfirmed";
  try {
    const response = await readProviderJson(operator.request, operator.accessToken, url, { method: "POST", body, reason });
    if (response.status !== 200) return refuse(reason);
    const result = receipt(target, response.body);
    if (result === "unknown") return refuse(reason);
    if (result === "pending") return { state: "pending", resource: target };
    const after = await inspect(operator);
    if (!isDeepStrictEqual(after.resources, { ...before, [key]: to })) return refuse(reason);
    return { state: "verified", resource: target };
  } catch {
    return refuse(reason);
  }
};

export const runPreviewSandbox = async (args, { auth, request }) => {
  const [command, target, confirmation] = args;
  const check = command === "--check" && args.length === 1;
  if (!check && !(command === "--create" && args.length === 3 && confirmation === "--project=" + projectId &&
    isString(target) && Object.hasOwn(creates, target))) return refuse("usage");

  let accessToken;
  try {
    accessToken = await auth();
    if (!isString(accessToken) || !accessTokenPattern.test(accessToken)) return refuse("authentication");
  } catch {
    return refuse("authentication");
  }
  const operator = { accessToken, request };
  try {
    const before = await inspect(operator);
    if (check || before.state === "refused" || before.state === "blocked") return before;
    return create(operator, target, before.resources);
  } catch {
    return refuse("sandbox-project");
  }
};

const auth = async () => {
  const value = await runTool("gcloud", ["auth", "print-access-token", "--quiet", "--project=" + projectId], {
    cwd: homedir(), timeoutMs: 30_000, maxOutput: 4098,
    env: { ...process.env, CLOUDSDK_CORE_DISABLE_FILE_LOGGING: "true", CLOUDSDK_CORE_DISABLE_PROMPTS: "true" },
  });
  return value?.trim();
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await runPreviewSandbox(process.argv.slice(2), { auth, request: fetch });
  console.log(JSON.stringify(result));
  if (result.state !== "verified") process.exitCode = 1;
}
