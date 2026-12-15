import assert from "node:assert/strict";
import { test } from "node:test";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { isolatedBuildInputs, prepareBuildHandoff, readBuildHandoff } from "./build-inputs.mjs";
import { labelsFor } from "./registry.test-utils.mjs";
import { repositoryId } from "./target.mjs";

const head = "a".repeat(40);
const desired = (pr) => desiredPreviewEnvironment({
  repository_id: repositoryId, pr_number: pr, head_sha: head, head_ref: "feat/private-ref-" + pr,
});

test("only sends the exact checkout, generation-specific name and labelled local Docker build to the candidate runner", () => {
  const scope = desired(17);
  const inputs = isolatedBuildInputs(scope, "901");
  assert.deepEqual(inputs, {
    checkout_sha: head,
    artifact_name: `workspace-preview-pr-17-${head}-1-901`,
    buildx_args: [
      "buildx", "build", "--platform", "linux/amd64", "--target", "production",
      "--load", "--provenance=false", "--sbom=false",
      "--file", "candidate/apps/deskohub-workspace-api/Dockerfile",
      ...Object.entries(labelsFor(scope)).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
      "--tag", "workspace-backend-preview:artifact", "candidate",
    ],
  });
  const next = isolatedBuildInputs(scope, "902");
  assert.notEqual(inputs.artifact_name, next.artifact_name);
  assert.deepEqual(inputs.buildx_args, next.buildx_args);
  const other = isolatedBuildInputs(desired(18), "901");
  assert.notEqual(inputs.artifact_name, other.artifact_name);
  assert.notDeepEqual(inputs.buildx_args, other.buildx_args);
});

test("refuses malformed generations and substituted image labels", () => {
  const scope = desired(17);
  for (const invalid of [undefined, 1, "0", "01", "1".repeat(21), "1\n--push"]) {
    assert.throws(() => isolatedBuildInputs(scope, invalid), TypeError);
  }
  scope.resources.labels = desired(18).resources.labels;
  assert.throws(() => isolatedBuildInputs(scope, "901"), TypeError);
});

test("the single-line handoff rebuilds each PR's exact arguments without carrying commands", () => {
  for (const pr of [17, 18]) {
    const inputs = isolatedBuildInputs(desired(pr), "9876543210987654321");
    const output = prepareBuildHandoff(inputs);
    assert.equal(output, inputs.artifact_name);
    const parsed = readBuildHandoff(output);
    assert.deepEqual(parsed, inputs);
    parsed.buildx_args.push("--push");
    assert.equal(prepareBuildHandoff(parsed), undefined);
    assert.deepEqual(readBuildHandoff(output), inputs);
    assert.equal(prepareBuildHandoff({ ...inputs, token: "extra" }), undefined);
    assert.equal(prepareBuildHandoff({ ...inputs, checkout_sha: "b".repeat(40) }), undefined);
    assert.equal(prepareBuildHandoff({ ...inputs, artifact_name: output.replace(`-${pr}-`, "-19-") }), undefined);
  }
});

test("rejects pilot names, extra lines and noncanonical build identities", () => {
  const name = isolatedBuildInputs(desired(17), "901").artifact_name;
  for (const invalid of [
    null, undefined, {}, [name], name + "\n", " " + name, name + "\nkey=value", name + " --push",
    name.replace("-17-", "-017-"), name.replace("-17-", "-0-"), name.replace(head, head.toUpperCase()),
    name.replace("-1-901", "-2-901"), name.replace("-1-901", "-1"), name + "0".repeat(18),
    name.replace("901", "0"), name.replace("901", "0901"), "1".repeat(129),
  ]) assert.equal(readBuildHandoff(invalid), undefined);
  assert.equal(prepareBuildHandoff(null), undefined);
});
