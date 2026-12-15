// Inputs only. The isolated candidate runner gets no controller state,
// provider credentials, registry destination or executable shell fragment.
import { previewEnvironmentLabels } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { decimalPattern } from "./build-record.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";

// Call only after a fresh build checkpoint. These public values are never
// evidence of authority. Publication checks the receipt again on trusted main.
export function isolatedBuildInputs(desired, generation) {
  const canonical = canonicalDesired(desired);
  if (!canonical || typeof generation !== "string" || !decimalPattern.test(generation)) {
    throw new TypeError("Invalid preview build identity.");
  }
  const { resources, version } = canonical;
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
      "--file", "candidate/apps/deskohub-workspace-api/Dockerfile",
      ...Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
      "--tag", "workspace-backend-preview:artifact", "candidate",
    ],
  };
}
