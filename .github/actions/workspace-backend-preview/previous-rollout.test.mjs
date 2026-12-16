import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { previousRollout } from "./previous-rollout.mjs";
import { observePreviewRollout } from "./rollout-plan.mjs";
import { absent, branchFor, digest, input, inventoryOf, liveRequest, observation, sha } from "./rollout-plan.test-utils.mjs";

const pr = 41;
const head = sha("a");
const earlier = sha("c");
const oldDeployment = "dpl_earlier";
const oldDigest = digest("e");
const desired = desiredPreviewEnvironment(liveRequest(pr, head));
const roles = Object.keys(desired.resources.services);

/** Every service still serves the earlier head; the frontend and image are at the new one. */
const updateObservation = () => {
  const observed = observation(pr, head);
  const before = observation(pr, earlier);
  for (const role of roles) {
    Object.assign(before.services[role].value, { deployment_id: oldDeployment, image_digest: oldDigest });
    observed.services[role] = before.services[role];
  }
  return observed;
};

/** The private planner result for one observation, as the build controller receives it. */
const planned = async (observed = updateObservation()) => {
  const result = await observePreviewRollout(input(pr, head, inventoryOf(observed)));
  assert.equal(result.state, "planned");
  return { desired: structuredClone(desired), ...result };
};

const mutatedService = async (role, change) => {
  const snapshot = await planned();
  Object.assign(snapshot.services[role].value, change);
  return previousRollout(snapshot);
};

describe("previousRollout", () => {
  test("names the earlier head every service still serves", async () => {
    const snapshot = await planned();
    assert.equal(snapshot.rollout.action, "provision");
    assert.deepEqual(previousRollout(snapshot), {
      previous: desiredPreviewEnvironment(liveRequest(pr, earlier)),
      servingDatabase: { version: "4", endpoint: "b".repeat(64) },
      imageDigest: oldDigest,
      deploymentId: oldDeployment,
    });
  });

  test("refuses a rollout that is not an in-place update of every service", async () => {
    const reuse = await observePreviewRollout(input(pr, head, inventoryOf(observation(pr, head))));
    assert.equal(reuse.rollout.action, "reuse");
    assert.equal(previousRollout({ desired, ...reuse }), undefined);

    const withQueue = updateObservation();
    withQueue.queues[Object.keys(desired.resources.queues)[0]] = absent;
    assert.equal(previousRollout(await planned(withQueue)), undefined);

    const withCreate = updateObservation();
    withCreate.services[roles[0]] = absent;
    assert.equal(previousRollout(await planned(withCreate)), undefined);

    const partial = updateObservation();
    partial.services[roles[0]] = observation(pr, head).services[roles[0]];
    assert.equal(previousRollout(await planned(partial)), undefined);

    for (const change of [
      (rollout) => { rollout.state = "refused"; },
      (rollout) => { rollout.action = "reuse"; },
      (rollout) => { rollout.environment_id = "wp-000000-41"; },
      (rollout) => { rollout.head_sha = earlier; },
      (rollout) => { delete rollout.deployment_id; },
      (rollout) => { rollout.services = rollout.services.toReversed(); },
      (rollout) => { rollout.services = rollout.services.slice(1); },
      (rollout) => { rollout.services[0] = { ...rollout.services[0], change: "create" }; },
      (rollout) => { rollout.services[0] = { ...rollout.services[0], name: "wp-other-api" }; },
      (rollout) => { rollout.queues = undefined; },
      (rollout) => { rollout.queues = [{ topic: "x", name: "x", change: "create" }]; },
    ]) {
      const snapshot = await planned();
      change(snapshot.rollout);
      assert.equal(previousRollout(snapshot), undefined);
    }
  });

  test("refuses a desired environment that is not canonical", async () => {
    for (const change of [
      (value) => { value.environment_id = "wp-000000-41"; },
      (value) => { value.branch.backend_branch_tag = "b-000000000000"; },
      (value) => { value.extra = true; },
    ]) {
      const snapshot = await planned();
      change(snapshot.desired);
      assert.equal(previousRollout(snapshot), undefined);
    }
    assert.equal(previousRollout({ ...(await planned()), desired: undefined }), undefined);
    assert.equal(previousRollout(), undefined);
    assert.equal(previousRollout(null), undefined);
  });

  test("requires every service present, ready and canonically named", async () => {
    for (const role of roles) {
      for (const entry of [absent, undefined, { state: "unknown", reason: "x" }]) {
        const snapshot = await planned();
        snapshot.services[role] = entry;
        assert.equal(previousRollout(snapshot), undefined);
      }
      assert.equal(await mutatedService(role, { ready: false }), undefined);
      assert.equal(await mutatedService(role, { ready: "true" }), undefined);
      assert.equal(await mutatedService(role, { name: `${desired.resources.services[role]}-x` }), undefined);
    }
    assert.equal(previousRollout({ ...(await planned()), services: undefined }), undefined);
  });

  test("requires one valid earlier commit with its own revision tag", async () => {
    for (const role of roles) {
      for (const commit of [sha("d"), head, earlier.toUpperCase(), earlier.slice(1), undefined]) {
        assert.equal(await mutatedService(role, { commit_sha: commit }), undefined);
      }
    }
    // A different commit whose revision tag collides with the head's.
    const collision = `${head.slice(0, 16)}${"f".repeat(24)}`;
    const snapshot = await planned();
    for (const role of roles) snapshot.services[role].value.commit_sha = collision;
    assert.equal(previousRollout(snapshot), undefined);
  });

  test("requires one valid earlier deployment, digest and the approved branch", async () => {
    for (const role of roles) {
      for (const change of [
        { deployment_id: "dpl_other" }, { deployment_id: "earlier" }, { deployment_id: undefined },
        { image_digest: digest("f") }, { image_digest: "sha256:E" }, { image_digest: undefined },
        { database_branch_id: "br-other" }, { database_branch_id: undefined },
        { branch_tag: "b-000000000000" }, { branch_tag: undefined },
      ]) {
        assert.equal(await mutatedService(role, change), undefined);
      }
    }
    const sameDeployment = await planned();
    for (const role of roles) sameDeployment.services[role].value.deployment_id = sameDeployment.rollout.deployment_id;
    assert.equal(previousRollout(sameDeployment), undefined);

    const otherBranch = await planned();
    otherBranch.rollout.database_branch_id = branchFor(pr + 1);
    assert.equal(previousRollout(otherBranch), undefined);
  });

  test("requires one database pin that the writer endpoint serves", async () => {
    for (const role of roles) {
      for (const change of [
        { database_version: "5" }, { database_version: "04" }, { database_version: undefined },
        { database_endpoint: "a".repeat(64) }, { database_endpoint: undefined },
      ]) {
        assert.equal(await mutatedService(role, change), undefined);
      }
    }
    for (const writerEndpoint of ["a".repeat(64), "B".repeat(64), undefined]) {
      assert.equal(previousRollout({ ...(await planned()), writerEndpoint }), undefined);
    }
  });

  test("returns copies that do not change with its inputs", async () => {
    const snapshot = await planned();
    const result = previousRollout(snapshot);
    snapshot.services[roles[0]].value.database_version = "9";
    snapshot.desired.version.head_sha = sha("9");
    assert.deepEqual(result.servingDatabase, { version: "4", endpoint: "b".repeat(64) });
    assert.equal(result.previous.version.head_sha, earlier);
  });
});
