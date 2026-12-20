// One synthetic first deployment, driven through the real request, approval
// and build entry points. Nothing is preloaded: the frontend request creates
// the Vercel deployment, the test moves that same deployment to READY with
// its GitHub status and Neon branch, the reviewer approves what discovery
// found, and the idle build record follows from the recorded approval.
// Every value is a stub; nothing here reaches a real provider.
import assert from "node:assert/strict";
import {
  createRequestedFrontend, prepareFrontendRequest,
} from "../../../packages/workspace-infrastructure/src/preview/request-preview-deployment.mjs";
import { reviewedBuilds } from "../../../packages/workspace-infrastructure/src/preview/registry-deploy.test-utils.mjs";
import { prepareDiscoveredApproval, recordPreparedApproval } from "./approval-controller.mjs";
import { frontendTransport } from "./deployment-request-controller.test-utils.mjs";
import { timedRecordWorld } from "./drain-receipt.test-utils.mjs";
import { createPreviewBuildController } from "./preview-build-controller.mjs";
import { integrationReady, setup } from "./provider-inventory.test-utils.mjs";

/** Integration parts that can still be in progress when a step runs. */
export const integrationParts = ["deployment", "status", "branch"];

/**
 * A PR that asks for a preview and has nothing else: no approval row,
 * Vercel or GitHub deployment, Neon branch, registry row or repository,
 * build record, request journal entry or stage object. The approval ledger
 * object is absent too, until the operator's `initializeLedger`.
 *
 * Each step calls the real entry point and returns its answer without
 * asserting success, so a caller can stop between any two steps and change
 * the world: `initializeLedger`, `request`, `integrate`, `approve`,
 * `initializeBuild`. `controller()` gives a fresh build controller over the
 * same options for the registry, claim and build steps that follow.
 */
export function firstDeploymentWorld(number = 1) {
  const suite = setup();
  const { runs: [run], record: ledger } = reviewedBuilds(suite, [number]);
  const { world } = suite;
  const pr = world.prs.get(number);
  // The shared suite records an integration result when it opens the PR.
  // This journey starts before the integration has done anything.
  world.deployments.clear();
  world.githubDeployments.length = 0;
  world.statuses.clear();
  world.branches.clear();
  world.endpoints.clear();
  assert.equal(run.slot.live, false);
  assert.equal(suite.registryState.objects.has(run.row), false);
  assert.equal(ledger.versions.length, 0);

  const { desired } = run;
  const journal = timedRecordWorld();
  const transport = frontendTransport(suite, run.options, desired, journal);
  const state = { requested: undefined, binding: undefined };

  const deploymentReader = (read) => (input, init) =>
    init.headers?.Authorization === "Bearer " + transport.options.deploymentRequestToken ||
    init.headers?.Authorization === "Bearer " + transport.options.receiptAccessToken
      ? transport.options.request(input, init)
      : read(input, init);
  const options = {
    ...run.options, deploymentRequestToken: transport.options.deploymentRequestToken,
    request: deploymentReader(run.options.request),
  };
  const discovered = { ...options };

  /** Show the reviewer the request proposal, then submit it as reviewed. */
  async function request() {
    const proposal = await prepareFrontendRequest(transport.options);
    if (proposal.state !== "proposed") return { proposal };
    transport.reviews[0] = proposal.comment;
    const answer = await createRequestedFrontend(transport.submit);
    if (answer.state === "requested") state.requested = answer.deployment_id;
    return { proposal, answer };
  }

  /**
   * What Vercel, its GitHub integration and the Neon integration record for
   * the deployment the request created: READY with its assigned URL, a
   * successful GitHub deployment status and a ready `preview/<head ref>`
   * branch. Name parts in `pending` to leave them in progress: the
   * deployment still BUILDING, the GitHub status still in progress, or the
   * Neon branch still initializing. Returns the provider IDs as the
   * approval row will name them.
   */
  function integrate({ deploymentId = state.requested, pending = [] } = {}) {
    assert.ok(pending.every((part) => integrationParts.includes(part)));
    const created = world.deployments.get(deploymentId);
    assert.ok(created, "only a requested deployment can become ready");
    const binding = integrationReady(world, number, pr.head.sha, pr.head.ref, deploymentId);
    // Keep Vercel's own record of the created deployment. Only its state
    // and assigned URL change.
    const { url } = world.deployments.get(deploymentId);
    const ready = !pending.includes("deployment");
    world.deployments.set(deploymentId, Object.assign(created, ready ? { readyState: "READY", url } : {
      readyState: "BUILDING",
    }));
    const record = world.githubDeployments.at(-1);
    if (pending.includes("status")) world.statuses.get(record.id)[0].state = "in_progress";
    if (pending.includes("branch")) world.branches.get(binding.neon_branch_id).current_state = "init";
    state.binding = binding;
    return binding;
  }

  const initializeLedger = () => run.setup();

  /**
   * The approval workflow: prepare from fresh discovery, then record after
   * the reviewer pastes `comment(prepared)` into the environment review.
   * Return `undefined` from `comment` for a review without the line.
   */
  async function approve({ comment = (prepared) => JSON.parse(prepared.output).comment } = {}) {
    const prepared = await prepareDiscoveredApproval(discovered);
    if (prepared.state !== "prepared") return { prepared };
    const reviewed = run.reviewed(prepared);
    const pasted = comment(prepared);
    const writer = deploymentReader(reviewed.request);
    const recorded = await recordPreparedApproval({
      ...reviewed, deploymentRequestToken: discovered.deploymentRequestToken,
      async request(input, init) {
        const response = await writer(input, init);
        if (!new URL(input).pathname.endsWith("/approvals")) return response;
        const approvals = await response.json();
        return Response.json(approvals.map(({ comment: _, ...review }) =>
          pasted === undefined ? review : { ...review, comment: pasted }));
      },
    });
    return { prepared, recorded };
  }

  const controller = () => createPreviewBuildController(options);
  const initializeBuild = () => controller().initializeBuild();
  const approvals = () => {
    const live = ledger.live();
    return live && { generation: live.generation, ...JSON.parse(live.bytes) };
  };

  return {
    suite, world, pr, desired, ledger, journal, transport, state,
    discovered, options, slot: run.slot, candidate: run.candidate, registryRow: run.row,
    initializeLedger, request, integrate, approve, controller, initializeBuild, approvals,
  };
}

/** Requested and integrated, paused before approval. */
export async function readyFirstDeployment(number = 1, integration = {}) {
  const journey = firstDeploymentWorld(number);
  assert.deepEqual(await journey.initializeLedger(), { state: "initialized" });
  const { proposal, answer } = await journey.request();
  assert.equal(proposal.state, "proposed", proposal.reason);
  assert.equal(answer.state, "requested");
  journey.integrate(integration);
  return journey;
}
