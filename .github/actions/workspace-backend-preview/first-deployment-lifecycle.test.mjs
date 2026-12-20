import assert from "node:assert/strict";
import { test } from "node:test";
import { drainReceiptKey, drainConfirmationKey } from "./drain-record.mjs";
import { publishPreviewBuild } from "./build-publication.mjs";
import { readPreviewApprovals } from "./approval-record.mjs";
import { createLeaseReader } from "./coordinator-reader.mjs";
import { createPreviewBuildController } from "./preview-build-controller.mjs";
import {
  firstDeploymentWorld, integrationParts, readyFirstDeployment,
} from "./first-deployment-lifecycle.test-utils.mjs";
import { immutableRepository, registryKey } from "./registry.test-utils.mjs";
import { previewRegistryRow } from "./registry-state.test-utils.mjs";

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

test("build initialization refuses unverified provenance, closure history, unreadable lookups and bad tokens after approval", async () => {
  const journey = await readyFirstDeployment();
  assert.equal((await journey.approve()).recorded?.state, "approved");
  const { desired, journal, transport, options } = journey;
  const intent = journal.at(transport.key);
  const confirmation = journal.at(transport.confirmation);
  const drainReceipt = journal.at(drainReceiptKey(desired.environment_id));
  const drainConfirmation = journal.at(drainConfirmationKey(desired.environment_id));
  const snapshot = structuredClone({ intent, confirmation, drainReceipt, drainConfirmation });
  const restore = () => {
    const clean = structuredClone(snapshot);
    Object.assign(intent, clean.intent);
    Object.assign(confirmation, clean.confirmation);
    Object.assign(drainReceipt, clean.drainReceipt);
    Object.assign(drainConfirmation, clean.drainConfirmation);
  };

  for (const [label, corrupt] of [
    ["soft-deleted confirmation", () => { confirmation.softDeleted.push("919"); }],
    ["soft-deleted intent", () => { intent.softDeleted.push("919"); }],
    ["missing confirmation", () => { confirmation.live = undefined; }],
    ["missing intent", () => { intent.live = undefined; }],
    ["mismatched deployment", () => {
      const entry = JSON.parse(new TextDecoder().decode(confirmation.live.bytes));
      entry.deployment_id = "dpl_other";
      confirmation.live.bytes = new TextEncoder().encode(JSON.stringify(entry));
    }],
    ["soft-deleted drain receipt", () => { drainReceipt.softDeleted.push("919"); }],
    ["soft-deleted drain confirmation", () => { drainConfirmation.softDeleted.push("919"); }],
    ["live drain receipt", () => { drainReceipt.live = { generation: "77", createdAt: new Date().toISOString(), bytes: new Uint8Array([123, 125]) }; }],
  ]) {
    corrupt();
    assert.deepEqual(await journey.initializeBuild(), { state: "refused", reason: "deployment-unverified" }, label);
    absentBuild(journey);
    restore();
  }

  for (const token of ["deploymentRequestToken", "receiptAccessToken"]) {
    const refusedRequest = async (input, init) =>
      init?.headers?.Authorization === "Bearer " + options[token]
        ? new Response(null, { status: 403 })
        : options.request(input, init);
    assert.deepEqual(
      await createPreviewBuildController({ ...options, request: refusedRequest }).initializeBuild(),
      { state: "refused", reason: "deployment-unverified" },
      "refused lookup " + token,
    );
    absentBuild(journey);

    for (const [label, value] of [
      ["missing", undefined],
      ["other journal token", options[token === "deploymentRequestToken" ? "receiptAccessToken" : "deploymentRequestToken"]],
      ["approvalAccessToken", options.approvalAccessToken],
      ["sandboxAccessToken", options.sandboxAccessToken],
      ["GH_TOKEN", options.credentials.GH_TOKEN],
      ["NEON_API_KEY", options.credentials.NEON_API_KEY],
      ["VERCEL_CLIENT_SECRET", options.credentials.VERCEL_CLIENT_SECRET],
    ]) {
      assert.deepEqual(
        await createPreviewBuildController({ ...options, [token]: value }).initializeBuild(),
        { state: "refused", reason: "deployment-unverified" },
        `${token}=${label}`,
      );
      absentBuild(journey);
    }
    for (const occupied of ["approvalWriterToken", "changeAccessToken", "progressAccessToken"]) {
      assert.deepEqual(
        await createPreviewBuildController({ ...options, [occupied]: options[token] }).initializeBuild(),
        { state: "refused", reason: "deployment-unverified" },
        `${token} shared with ${occupied}`,
      );
      absentBuild(journey);
    }
  }

  assert.deepEqual(await journey.initializeBuild(), { state: "initialized" });
  assert.equal(journey.slot.writes.length, 1);
});

test("build initialization rechecks deployment provenance and closure history right before write and on readback", async () => {
  for (const stage of ["before-write", "readback"]) {
    for (const target of ["confirmation", "drain-receipt", "drain-confirmation"]) {
      const journey = await readyFirstDeployment();
      assert.equal((await journey.approve()).recorded?.state, "approved");
      const { desired, journal, transport, options } = journey;
      const damageKey = target === "confirmation"
        ? transport.confirmation
        : target === "drain-receipt"
          ? drainReceiptKey(desired.environment_id)
          : drainConfirmationKey(desired.environment_id);
      const buildKey = "preview-builds/v1/" + desired.environment_id + ".json";
      let historyChecks = 0;
      const request = async (input, init) => {
        const url = new URL(input);
        if (stage === "before-write" && url.host === "storage.googleapis.com" &&
            url.searchParams.get("prefix") === buildKey && url.searchParams.get("softDeleted") === "true" &&
            ++historyChecks === 2) {
          journal.at(damageKey).softDeleted.push("919");
        }
        const response = await options.request(input, init);
        if (stage === "readback" && init?.method === "POST" && url.searchParams.get("name") === buildKey) {
          journal.at(damageKey).softDeleted.push("919");
        }
        return response;
      };
      const result = await createPreviewBuildController({ ...options, request }).initializeBuild();
      assert.equal(result.state, "refused", `${stage}/${target}`);
      if (stage === "before-write") {
        assert.equal(result.reason, "unauthorized", `${stage}/${target}`);
        absentBuild(journey);
      } else {
        assert.equal(result.reason, "initial-build-unconfirmed", `${stage}/${target}`);
        assert.equal(journey.slot.writes.length, 1);
      }
    }
  }
});

test("confirmed deployment provenance stays pinned across registry preparation, claim and build checkpoint", async () => {
  const journey = await readyFirstDeployment();
  assert.equal((await journey.approve()).recorded?.state, "approved");
  assert.deepEqual(await journey.initializeBuild(), { state: "initialized" });
  const { desired, journal, transport, options, suite } = journey;
  const confirmation = journal.at(transport.confirmation);
  const drain = journal.at(drainReceiptKey(desired.environment_id));

  // Registry preparation refuses drift before create and on confirmation.
  const guard = await journey.controller().prepareRegistry();
  assert.equal(guard.state, "prepared");
  confirmation.softDeleted.push("919");
  assert.equal(await guard.beforeCreate(), false);
  confirmation.softDeleted.pop();

  const secondGuard = await journey.controller().prepareRegistry();
  assert.equal(secondGuard.state, "prepared");
  assert.equal(await secondGuard.beforeCreate(), true);
  const repo = immutableRepository(desired);
  const rowKey = registryKey(desired);
  suite.registryState.putObject(rowKey, previewRegistryRow(desired, repo.createTime));
  const rowGeneration = suite.registryState.objects.get(rowKey).generation;
  drain.softDeleted.push("919");
  assert.equal(await secondGuard.confirm({ created: repo.createTime, generation: rowGeneration }), false);
  drain.softDeleted.pop();

  // Once the managed repository exists, claim and checkpoint require intact provenance.
  const controller = createPreviewBuildController({
    ...options,
    request: (input, init) => {
      const url = new URL(input);
      if (url.hostname === "artifactregistry.googleapis.com" && url.pathname === "/v1/" + repo.name) {
        return Response.json(repo);
      }
      return options.request(input, init);
    },
  });
  const claimed = await controller.claim();
  assert.equal(claimed.state, "claimed", claimed.reason);
  assert.equal((await controller.beforeBuild(claimed.receipt)).state, "verified");

  confirmation.softDeleted.push("919");
  assert.deepEqual(await controller.beforeBuild(claimed.receipt), {
    state: "refused", reason: "deployment-unverified",
  });
  confirmation.softDeleted.pop();

  drain.softDeleted.push("919");
  assert.deepEqual(await controller.beforeBuild(claimed.receipt), {
    state: "refused", reason: "deployment-unverified",
  });
  drain.softDeleted.pop();

  // Publication with confirmed provenance succeeds when intact and refuses on late drift.
  const publishOptions = (req, onStage) => ({
    ...options,
    request: req,
    receipt: claimed.receipt,
    readLease: createLeaseReader(options.connectCoordinator),
    readApprovals: () => readPreviewApprovals({ accessToken: options.approvalAccessToken, request: req }),
    stageArtifact: async () => {
      onStage?.();
      return { archive: "/synthetic/image.tar", archiveDigest: "a".repeat(64) };
    },
    pushImage: async () => suite.publish(journey.candidate),
  });
  const repoRequest = (input, init) => {
    const url = new URL(input);
    if (url.hostname === "artifactregistry.googleapis.com" && url.pathname === "/v1/" + repo.name) {
      return Response.json(repo);
    }
    return options.request(input, init);
  };
  let pushed = false;
  const lateRefused = await publishPreviewBuild({
    ...publishOptions(repoRequest, () => { confirmation.softDeleted.push("919"); }),
    pushImage: async () => { pushed = true; return suite.publish(journey.candidate); },
  });
  assert.equal(lateRefused.state, "refused");
  assert.equal(pushed, false);
  confirmation.softDeleted.pop();

  const published = await publishPreviewBuild(publishOptions(repoRequest));
  assert.equal(published.state, "published", published.reason);
});
