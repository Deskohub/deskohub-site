// One synthetic PR from its first frontend request to an observed preview.
// Every record a step reads was written by an earlier step of the same
// journey: the request and confirmation, the integration's deployment and
// branch, the approval, the idle build record, the Alchemy registry, the
// claimed and released build, the published image, and the foundation,
// services and publishers. Every value is a stub; nothing reaches a real
// provider, and no step activates queue publishing.
import assert from "node:assert/strict";
import { prepareBuildReceipt } from "../../../../.github/actions/workspace-backend-preview/build-receipt.mjs";
import { receiptForJob } from "./preview-build-jobs.test-utils.mjs";
import { createLeaseReader } from "../../../../.github/actions/workspace-backend-preview/coordinator-reader.mjs";
import { readPreviewApprovals } from "../../../../.github/actions/workspace-backend-preview/approval-record.mjs";
import { publishPreviewBuild } from "../../../../.github/actions/workspace-backend-preview/build-publication.mjs";
import {
  firstDeploymentScope, firstDeploymentWorld, integrationDeploymentId,
} from "../../../../.github/actions/workspace-backend-preview/first-deployment-lifecycle.test-utils.mjs";
import { sha } from "../../../../.github/actions/workspace-backend-preview/provider-inventory.test-utils.mjs";
import { migrationSample } from "./verify-preview-migration.test-utils.mjs";
import { publishedFlows } from "./plan-preview-e2e.test-utils.mjs";
import { createInstalledPreview, createRequestedPublishingPreview } from "./create-requested-foundation.mjs";
import { createRequestedRegistry } from "./create-requested-registry.mjs";
import { initialServiceSandbox } from "./initial-service-deploy.test-utils.mjs";
import { installedRun, publishedInstalledRun } from "./installed-preview.test-utils.mjs";
import { inspectRequestedPreview } from "./inspect-requested-preview.mjs";
import { databaseFor } from "./preview-frontend.test-utils.ts";
import { requestedPreview } from "./requested-preview.mjs";

/** The steps `publishFirstPreview` runs, in order. */
export const publicationSteps = [
  "ledger", "request", "integrate", "approve", "build", "registry", "claim", "publish", "provision", "observe",
];

/** A synthetic artifact the build staged. Only its digest and path are read. */
const syntheticArtifact = async () => ({ archive: "/synthetic/image.tar", archiveDigest: "a".repeat(64) });

/**
 * A first-deployment world that can continue past its idle build record.
 *
 * `flows: "none"` turns the PR into a label-only request without E2E flows
 * before anything is requested; leave it out for the PR's selected flow.
 * `sandbox` is the `initialServiceSandbox()` that serves the foundation,
 * services, publishers and frontend probe; pass one to keep using it in a
 * later stage. The Vercel deployment the request creates already has the ID
 * the integration, approval, frontend and probe use.
 *
 * Each step calls the real entry point and returns its answer without
 * asserting success. Beyond `firstDeploymentWorld`'s steps:
 * `createRegistry()`, `claim()` (claim and pre-build check, also kept as
 * `publication.claimed`), `publish({ receipt, stageArtifact, pushImage })`,
 * `inspect(extra)`, `provision()` (the `forBuild` run and its answer, the
 * run also kept as `publication.provisioned`) and `observe(extra)`, which
 * probes through that run with the version `1` database pin.
 * `installed: true` provisions through `createInstalledPreview` with the
 * deployment's own `runtimeRecordSandbox` and separate synthetic writer
 * credentials instead of the fixture-only runtime handoff. Its
 * `publication.provisioned` keeps the record as `.record` but no writer:
 * later stages read with its `bindingJournalToken` alone.
 * `loseReply(match)` lets the next matching provider
 * request reach the provider and then throws instead of answering.
 * `repository()` and `registryWrites` show the Artifact Registry repository
 * and the registry writes so far.
 */
export function firstPublicationWorld(number = 1, { flows, installed = false, sandbox = initialServiceSandbox(), scope } = {}) {
  // The synthetic PR opens on head `sha("a")`. Vercel creates the
  // deployment under the ID the integration and probe use for that head.
  const deploymentId = integrationDeploymentId(number, sha("a"));
  const journey = firstDeploymentWorld(number, { deploymentId, scope });
  assert.equal(journey.pr.head.sha, sha("a"));
  const { pr, options, desired, suite } = journey;
  if (flows === "none") {
    pr.body = "## E2E flows\n- none\n";
    pr.labels = [{ name: "workspace-preview" }];
  } else if (flows !== undefined) {
    pr.body = "## E2E flows\n- " + flows + "\n";
  }
  const losses = [];
  const forward = options.request;
  // Every later step shares this one request function and the records it
  // reaches. `discovered` and the frontend transport keep their own readers.
  options.request = async (input, init = {}) => {
    const url = new URL(input);
    const index = losses.findIndex((match) => match(url, init));
    if (index === -1) return forward(input, init);
    losses.splice(index, 1);
    await forward(input, init);
    throw new Error("synthetic lost reply");
  };
  const loseReply = (match) => losses.push(match);

  async function selected() {
    // The controller and publisher take the request every later step resolves.
    const current = await requestedPreview(options);
    if (current.state !== "requested") return current;
    assert.deepEqual(current.requested.environment, desired);
    const { requested } = options;
    for (const key of Object.keys(requested)) delete requested[key];
    Object.assign(requested, current.requested, { environment: desired });
    return current;
  }

  const createRegistry = () => createRequestedRegistry(options);
  const state = { claimed: undefined, handoff: undefined, provisioned: undefined };
  const readReceipt = (output) => receiptForJob(output, "initial", options, desired);
  async function claim() {
    const claimed = await journey.controller().claim();
    state.claimed = claimed;
    state.handoff = prepareBuildReceipt(claimed, "initial");
    const verified = claimed.state === "claimed"
      ? await journey.controller().beforeBuild(readReceipt(state.handoff)) : undefined;
    return { claimed, verified };
  }
  const pushImage = async (target) => {
    assert.deepEqual(target.desired, desired);
    return suite.publish(journey.candidate);
  };
  const publish = ({ handoff = state.handoff, receipt = readReceipt(handoff), stageArtifact = syntheticArtifact, pushImage: push = pushImage } = {}) =>
    publishPreviewBuild({
      ...options, receipt,
      readLease: createLeaseReader(options.connectCoordinator),
      readApprovals: () => readPreviewApprovals({ accessToken: options.approvalAccessToken, request: options.request }),
      stageArtifact, pushImage: push,
    });
  const inspect = (extra = {}) => inspectRequestedPreview({ ...options, ...extra });
  async function provision() {
    const built = sandbox.forBuild({ ...journey, options });
    if (!installed) {
      const result = await createRequestedPublishingPreview(built.options);
      state.provisioned = built;
      return { run: built, result };
    }
    const run = installedRun(sandbox, built, deploymentId);
    const result = await createInstalledPreview(run.options);
    state.provisioned = publishedInstalledRun(run);
    return { run, result };
  }
  const database = { ...databaseFor(number, desired.environment_id), version: "1" };
  function observe(extra = {}) {
    const run = state.provisioned ?? sandbox.forBuild({ ...journey, options });
    return inspectRequestedPreview({ ...run.options, database, ...extra });
  }
  // The frontend request and every later step read the PR's current
  // selection, never the one the suite resolved when it opened the PR.
  const requestFrontend = journey.request;
  const request = async () => {
    await selected();
    return requestFrontend();
  };

  return Object.assign(journey, {
    deploymentId, installed, sandbox, database, request, createRegistry, claim, pushImage, publish, inspect, provision, observe,
    loseReply,
    publication: state,
  });
}

/**
 * Run `journey` (a `firstPublicationWorld`) through `publicationSteps`,
 * asserting each answer, and stop after `until`. Resolves to the journey,
 * the deployment ID and, once observed, the observation.
 */
export async function publishFirstPreview(journey, { after, until = "observe" } = {}) {
  const last = publicationSteps.indexOf(until);
  assert.notEqual(last, -1, until);
  assert.ok(after === undefined || after === "ledger" || after === "approve");
  assert.ok(publicationSteps.indexOf(after) < last);
  const done = (step) => publicationSteps.indexOf(step) >= last;
  const result = { journey, deploymentId: journey.deploymentId };
  if (!after) {
    assert.deepEqual(await journey.initializeLedger(), { state: "initialized" });
    if (done("ledger")) return result;
  }
  if (after !== "approve") {
    const { proposal, answer } = await journey.request();
    assert.equal(proposal.state, "proposed", proposal.reason);
    assert.equal(answer?.state, "requested");
    assert.equal(answer.deployment_id, journey.deploymentId);
    if (done("request")) return result;
    journey.integrate();
    if (done("integrate")) return result;
    const { prepared, recorded } = await journey.approve();
    assert.equal(prepared.state, "prepared", prepared.reason);
    assert.equal(recorded.state, "approved", recorded.reason);
    if (done("approve")) return result;
  }
  assert.deepEqual(await journey.initializeBuild(), { state: "initialized" });
  if (done("build")) return result;
  const registry = await journey.createRegistry();
  assert.equal(registry.state, "repository-created", registry.reason);
  if (done("registry")) return result;
  const { claimed, verified } = await journey.claim();
  assert.equal(claimed.state, "claimed", claimed.reason);
  assert.equal(verified.state, "verified", verified.reason);
  if (done("claim")) return result;
  const published = await journey.publish();
  assert.equal(published.state, "published", published.reason);
  assert.deepEqual(await journey.inspect(), { state: "provision-required", action: "create" });
  if (done("publish")) return result;
  const { result: provisioned } = await journey.provision();
  assert.deepEqual(provisioned, {
    state: "publishing-configured", pr_number: Number(journey.desired.resources.pr_number),
    head_sha: journey.desired.version.head_sha,
  });
  if (done("provision")) return result;
  const observed = await journey.observe();
  assert.equal(observed.state, "observed", observed.reason);
  return { ...result, observed };
}


export function firstPreviewPair({ installed = false, recordCalls = false } = {}) {
  const numbers = [1, 2];
  const scope = firstDeploymentScope(numbers);
  const sandbox = initialServiceSandbox({ recordCalls });
  return numbers.map(number => firstPublicationWorld(number, { installed, scope, sandbox }));
}

/** Use the published worker, API and ledger for every later read. */
export async function firstCoverage(journey) {
  const sample = migrationSample(journey.publication.provisioned, journey.pr, journey.journal);
  const result = await publishedFlows(sample);
  for (const pr of journey.world.prs.values()) {
    if (pr !== journey.pr && pr.head.sha === journey.pr.head.sha) result.owners.push(pr);
  }
  return result;
}

/** Publish both branches against one initially empty ledger. */
export async function publishPreviewPair(pair = firstPreviewPair()) {
  const [original, sibling] = pair;
  await publishFirstPreview(original, { until: "approve" });
  await publishFirstPreview(sibling, { after: "ledger", until: "approve" });
  const published = await Promise.all(pair.map(journey => publishFirstPreview(journey, { after: "approve" })));
  return { original, sibling, published };
}
