// Inputs only. The isolated candidate runner gets no controller state,
// provider credentials, registry destination or executable shell fragment.
import { isDeepStrictEqual } from "node:util";
import { repositoryId } from "./target.mjs";
import { previewEnvironmentLabels, previewEnvironmentResources, previewEnvironmentVersion } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { decimalPattern } from "./build-record.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";

export const candidateName = "candidate";
export const candidateDockerfile = `${candidateName}/apps/deskohub-workspace-api/Dockerfile`;
export const imageTag = "workspace-backend-preview:artifact";

// Call only after a fresh build checkpoint. These public values are never
// evidence of authority. Publication checks the receipt again on trusted main.
export function isolatedBuildInputs(desired, generation) {
  const canonical = canonicalDesired(desired);
  if (!canonical || typeof generation !== "string" || !decimalPattern.test(generation)) {
    throw new TypeError("Invalid preview build identity.");
  }
  return buildInputs(canonical.resources, canonical.version, generation);
}

function buildInputs(resources, version, generation) {
  const labels = {
    ...resources.labels,
    [previewEnvironmentLabels.commit]: version.head_sha,
  };
  // Only the first workflow attempt can hold the named reviewer's approval.
  return {
    checkout_sha: version.head_sha,
    artifact_name: `workspace-preview-pr-${resources.pr_number}-${version.head_sha}-1-${generation}`,
    buildx_args: [
      "buildx", "build", "--platform", "linux/amd64", "--target", "production",
      "--load", "--provenance=false", "--sbom=false",
      "--file", candidateDockerfile,
      ...Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
      "--tag", imageTag, candidateName,
    ],
  };
}

// The artifact name alone carries the public PR, SHA, attempt and generation.
// Rebuild arguments locally so the job boundary never transports a command.
export function readBuildHandoff(output) {
  try {
    if (typeof output !== "string" || output.length > 128) return undefined;
    const match = /^workspace-preview-pr-([1-9][0-9]*)-([a-f0-9]{40})-1-([1-9][0-9]*)$/.exec(output);
    if (!match || !decimalPattern.test(match[3])) return undefined;
    const [, prNumber, headSha, generation] = match;
    const resources = previewEnvironmentResources({ repositoryId, prNumber });
    const version = previewEnvironmentVersion(resources.environment_id, headSha);
    const inputs = buildInputs(resources, version, generation);
    return inputs.artifact_name === output ? inputs : undefined;
  } catch {
    return undefined;
  }
}

export function prepareBuildHandoff(inputs) {
  try {
    const canonical = readBuildHandoff(inputs.artifact_name);
    return canonical && isDeepStrictEqual(inputs, canonical) ? canonical.artifact_name : undefined;
  } catch {
    return undefined;
  }
}
