// The owner setup and the protected per-PR writer check the same project,
// state store and federation. No credentials, default transport or writes.
import { isDeepStrictEqual } from "node:util";
import {
  previewSandboxProject as projectId, previewSandboxProjectNumber as projectNumber,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { observePreviewFrontendFederation } from "./frontend-access.mjs";
import { refuse } from "./inventory-evidence.mjs";
import { observePreviewStateBucket } from "./preview-state-bucket.mjs";
import { observeSandboxQueueEnqueuers } from "./project-grants.mjs";
import { readResource } from "./provider-read.mjs";

const project = { name: `projects/${projectNumber}`, projectId, state: "ACTIVE" };
const projectUrl = `https://cloudresourcemanager.googleapis.com/v3/${project.name}?fields=name,projectId,state`;

export const inspectPreviewSandbox = async (operator) => {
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
