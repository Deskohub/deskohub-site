import { isDeepStrictEqual } from "node:util";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { canonicalRef, repositoryId } from "./target.mjs";

// Read-only closure may still inspect a branch that cannot request work.
export const requestableRef = ref => canonicalRef(ref) && !ref.startsWith("dependabot/");

export const claimKeys = Object.freeze([
  "repository_id",
  "environment_id",
  "pr_number",
  "workflow_id",
  "run_id",
  "run_attempt",
  "workflow_sha",
  "head_sha",
]);

// Rebuild every endpoint and resource name before any asynchronous read.
// Each reader can be called independently. Always use the rebuilt copy.
export function canonicalDesired(desired) {
  try {
    const canonical = desiredPreviewEnvironment({
      repository_id: repositoryId,
      pr_number: desired.resources.pr_number,
      head_sha: desired.version.head_sha,
      head_ref: desired.branch.head_ref,
    });
    return isDeepStrictEqual(desired, canonical) ? canonical : undefined;
  } catch {
    return undefined;
  }
}
