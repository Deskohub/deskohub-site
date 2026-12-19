import assert from "node:assert/strict";
import { test } from "node:test";
import { drainReceiptKey, drainConfirmationKey } from "./drain-record.mjs";
import {
  firstDeploymentWorld, integrationParts, readyFirstDeployment,
} from "./first-deployment-lifecycle.test-utils.mjs";

const absentBuild = (journey) => {
  assert.equal(journey.slot.live, false);
  assert.deepEqual(journey.slot.writes, []);
  assert.deepEqual(journey.suite.writes, []);
  assert.equal(journey.suite.registryState.objects.has(journey.registryRow), false);
};

test("a first deployment goes from request through integration and approval to its idle build record", async () => {
  const journey = firstDeploymentWorld();
  const { world, pr, ledger, transport } = journey;
  assert.equal(world.deployments.size + world.branches.size + world.githubDeployments.length, 0);

  // The request reads the operator's ledger; nothing stands in for it.
  assert.notEqual((await journey.request()).proposal.state, "proposed");
  assert.equal(transport.posts.length, 0);
  assert.equal(journey.journal.uploads().length, 0);
  assert.deepEqual(await journey.initializeLedger(), { state: "initialized" });
  const empty = journey.approvals();
  assert.deepEqual(empty.approvals, []);

  const { proposal, answer } = await journey.request();
  assert.equal(proposal.state, "proposed");
  assert.ok(proposal.summary.includes("Approval record generation " + empty.generation));
  assert.ok(proposal.summary.includes("No previous approval, deployment, Neon branch, build history or stage."));
  assert.equal(answer.state, "requested");
  const deploymentId = answer.deployment_id;
  assert.equal(transport.posts.length, 1);
  assert.equal(journey.journal.uploads().length, 2);
  assert.ok(journey.journal.at(transport.confirmation).live);
  assert.ok(journey.journal.at(transport.key).live);
  // The integration has not answered yet: Vercel holds only its new record.
  assert.equal(world.deployments.get(deploymentId).readyState, "QUEUED");
  assert.equal(world.branches.size + world.githubDeployments.length, 0);
  absentBuild(journey);

  const binding = journey.integrate();
  assert.equal(binding.vercel_deployment_id, deploymentId);
  assert.equal(world.deployments.get(deploymentId).readyState, "READY");
  assert.deepEqual(world.deployments.get(deploymentId).gitSource, {
    type: "github", repoId: pr.head.repo.id, ref: pr.head.ref, sha: pr.head.sha, prId: pr.number,
  });

  const { prepared, recorded } = await journey.approve();
  assert.equal(prepared.state, "prepared", prepared.reason);
  const { decision } = JSON.parse(prepared.output);
  assert.equal(decision.generation, empty.generation);
  assert.deepEqual(decision.approval, {
    ...binding, repository_id: String(binding.repository_id), pr_number: String(binding.pr_number),
  });
  assert.equal(recorded.state, "approved", recorded.reason);
  const approved = journey.approvals();
  assert.equal(recorded.generation, approved.generation);
  assert.notEqual(approved.generation, empty.generation);
  assert.deepEqual(approved.approvals, [decision.approval]);
  assert.equal(ledger.versions.length, 2);
  absentBuild(journey);

  assert.deepEqual(await journey.initializeBuild(), { state: "initialized" });
  assert.deepEqual(journey.slot.writes, [{
    schema: "workspace-preview-build/v1",
    repository_id: decision.claim.repository_id,
    environment_id: decision.claim.environment_id,
    pr_number: decision.claim.pr_number,
    workflow_id: decision.claim.workflow_id,
    owner: null,
  }]);
  assert.equal(journey.slot.live, true);
  // The request, approval and build all name the deployment Vercel created.
  assert.deepEqual(journey.approvals().approvals.map((row) => row.vercel_deployment_id), [deploymentId]);
  assert.equal(transport.posts.length, 1);
  assert.equal((await journey.initializeBuild()).state, "refused");
  assert.equal(journey.slot.writes.length, 1);
});

for (const part of integrationParts) {
  test(`nothing is approved or built while the ${part} integration is pending`, async () => {
    const journey = await readyFirstDeployment(1, { pending: [part] });
    const before = journey.approvals();
    const { prepared, recorded } = await journey.approve();
    assert.equal(prepared.reason, "binding-invalid");
    assert.equal(recorded, undefined);
    assert.deepEqual(journey.approvals(), before);
    assert.equal(journey.ledger.versions.length, 1);
    assert.equal((await journey.initializeBuild()).reason, "approval-unverified");
    absentBuild(journey);

    // The same deployment, once ready, is approved from the same records.
    journey.integrate();
    const approved = await journey.approve();
    assert.equal(approved.recorded?.state, "approved", approved.prepared.reason);
    assert.equal(journey.approvals().approvals[0].vercel_deployment_id, journey.state.requested);
  });
}

test("a ready deployment without a recorded approval never initializes a build", async () => {
  const journey = await readyFirstDeployment();
  const controller = journey.controller();
  assert.equal((await controller.initializeBuild()).reason, "approval-unverified");
  assert.equal((await controller.claim()).reason, "approval-unverified");
  absentBuild(journey);
  assert.deepEqual(journey.approvals().approvals, []);
});

for (const [name, comment, reason] of [
  ["no review line", () => undefined, "controller-unverified"],
  ["the frontend request's line", (prepared, journey) => journey.transport.reviews[0], "approval-unverified"],
]) {
  test(`an approval reviewed with ${name} is not recorded or built`, async () => {
    const journey = await readyFirstDeployment();
    const before = journey.approvals();
    const { prepared, recorded } = await journey.approve({ comment: (output) => comment(output, journey) });
    assert.equal(prepared.state, "prepared");
    assert.equal(recorded.reason, reason);
    assert.deepEqual(journey.approvals(), before);
    assert.equal((await journey.initializeBuild()).reason, "approval-unverified");
    absentBuild(journey);
  });
}

test("the integration cannot substitute another deployment on the same approved commit", async () => {
  const journey = firstDeploymentWorld();
  await journey.initializeLedger();
  const { answer } = await journey.request();
  const created = journey.world.deployments.get(answer.deployment_id);
  const replacement = { ...created, id: "dpl_replaced" };
  journey.world.deployments.set(replacement.id, replacement);
  journey.integrate({ deploymentId: replacement.id });
  const result = await journey.approve();
  assert.equal(result.prepared.state, "refused");
  assert.deepEqual(journey.approvals().approvals, []);
  absentBuild(journey);
});

test("approval requires the original intent and exact confirmation in both protected phases", async () => {
  for (const late of [false, true]) {
    const journey = await readyFirstDeployment();
    const { journal, transport } = journey;
    const intent = journal.at(transport.key);
    const confirmation = journal.at(transport.confirmation);
    for (const defect of ["missing intent", "missing confirmation", "generation", "digest", "time", "deployment", "history"]) {
      const current = structuredClone({ intent, confirmation });
      const corrupt = () => {
        if (defect === "missing intent") intent.live = undefined;
        else if (defect === "missing confirmation") confirmation.live = undefined;
        else if (defect === "history") confirmation.softDeleted.push("919");
        else {
          const entry = JSON.parse(new TextDecoder().decode(confirmation.live.bytes));
          if (defect === "generation") entry.intent_generation = "901";
          if (defect === "digest") entry.intent_digest = "7".repeat(64);
          if (defect === "time") entry.deployment_created_at = "2021-01-01T00:00:00.000Z";
          if (defect === "deployment") entry.deployment_id = "dpl_sibling";
          confirmation.live.bytes = new TextEncoder().encode(JSON.stringify(entry));
        }
      };
      if (!late) corrupt();
      const { prepared, recorded } = await journey.approve({
        comment(result) {
          if (late) corrupt();
          return JSON.parse(result.output).comment;
        },
      });
      assert.equal((late ? recorded : prepared)?.state, "refused", defect);
      assert.deepEqual(journey.approvals().approvals, []);
      Object.assign(intent, current.intent);
      Object.assign(confirmation, current.confirmation);
    }
    assert.equal((await journey.approve()).recorded?.state, "approved");
  }
});

test("omitting or sharing access to request history never selects an unchecked approval", async () => {
  for (const field of ["missing", "approvalAccessToken", "sandboxAccessToken"]) {
    const journey = await readyFirstDeployment();
    journey.discovered.deploymentRequestToken = journey.options[field];
    assert.equal((await journey.approve()).prepared.state, "refused", field);
    assert.deepEqual(journey.approvals().approvals, []);
  }
});

test("a closed preview cannot be approved again even if the integration is ready", async () => {
  for (const key of [drainReceiptKey, drainConfirmationKey]) {
    const journey = await readyFirstDeployment();
    const { desired, journal } = journey;
    const { recorded } = await journey.approve({
      comment(result) {
        journal.at(key(desired.environment_id)).softDeleted.push("919");
        return JSON.parse(result.output).comment;
      },
    });
    assert.equal(recorded?.state, "refused");
    assert.equal((await journey.approve()).prepared.state, "refused");
    assert.deepEqual(journey.approvals().approvals, []);
    absentBuild(journey);
  }
});
