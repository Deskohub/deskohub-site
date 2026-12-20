// One synthetic first preview from its own publication journey to removal.
// Two PRs publish through `firstPreviewPair`; the first then drains, closes
// and is cleaned up over exactly what its journey wrote: the sandbox's
// services, revisions, queues and accounts, the Alchemy registry row and
// repository, the pushed image, the Vercel deployment the request created,
// the approval ledger and the journal bucket. No step replaces or resets
// them. The second PR stays published throughout as a real sibling. Every
// value is a stub; nothing reaches a real provider.
import assert from "node:assert/strict";
import { setTimeout as untilClosure } from "node:timers/promises";
import { previewQueueTopics } from "../../../workspace-cloud-run/src/preview-environment.mjs";
import { recordPreviewDrain } from "../../../../.github/actions/workspace-backend-preview/drain-controller.mjs";
import { immutableRepository, publishedCollection } from "../../../../.github/actions/workspace-backend-preview/registry.test-utils.mjs";
import { publishPreviewPair } from "./first-preview-publication.test-utils.mjs";
import { drainStorageFixture } from "./preview-drain.test-utils.mjs";
import { removingQueues } from "./preview-queue-removal.test-utils.mjs";
import { notFoundBody } from "./preview-registry-retirement.test-utils.ts";
import { closingOptions } from "./preview-shutdown.test-utils.mjs";
import { registryFixture } from "./registry-finalization.test-utils.mjs";
import { retirePreviewQueue } from "./retire-preview-queue.mjs";
import { closePreviewApi, withdrawPreviewFrontend } from "./stop-preview-admission.mjs";

const missing = (body) => Response.json(body, { status: 404 });

/**
 * The Alchemy registry the journey created, as `registryFixture` reads one:
 * its state row and lease in the provider inventory's state bucket, its
 * repository and its published images, all by reference. Only the row's
 * final deletion needs a handler of its own; every other state request
 * reaches the same transport that created the row.
 */
function originalRegistry(journey) {
  const { suite, desired, registryRow, registryWrites } = journey;
  const { objects } = suite.registryState;
  const repository = immutableRepository(desired);
  const key = "/v1/" + repository.name;
  const storage = {
    objects,
    request: async (input, init) => {
      const url = new URL(input);
      const name = decodeURIComponent(url.pathname.split("/o/")[1] ?? "");
      if (init.method !== "DELETE" || name !== registryRow) return journey.options.request(input, init);
      const item = objects.get(name);
      if (!item) return missing({ error: { code: 404, message: "No such object" } });
      if (url.searchParams.get("ifGenerationMatch") !== item.generation) return new Response(null, { status: 412 });
      registryWrites.push("delete");
      objects.delete(name);
      return new Response(null, { status: 204 });
    },
  };
  const request = async (input, init) => {
    assert.equal(init.method ?? "GET", "GET");
    const record = suite.repositories.get(new URL(input).pathname);
    return record ? Response.json(record) : missing(notFoundBody(repository.name.split("/").at(-1)));
  };
  return {
    storage, request,
    repositories: { has: (name) => suite.repositories.has("/v1/" + name) },
    collection: (url) => publishedCollection(url, suite.repositories, suite.images),
    // Deleting a repository deletes the images it holds.
    forget: () => {
      for (const tag of Object.keys(suite.images)) {
        if (tag.startsWith(desired.environment_id + "-")) delete suite.images[tag];
      }
      return suite.repositories.delete(key);
    },
  };
}

/**
 * Vercel's own record of the deployment the request created, as the
 * deployment retirement fixture lists it. A deletion removes that record.
 */
function originalDeployments(journey) {
  const { world, pr, deploymentId } = journey;
  const deployment = world.deployments.get(deploymentId);
  assert.equal(deployment.readyState, "READY");
  assert.equal(deployment.meta.githubPrId, String(pr.number));
  const { id, projectId, target, meta, readyState, createdAt } = deployment;
  const entries = new Map([[id, {
    deployment,
    listed: { uid: id, projectId, target, meta, state: readyState, readyState, created: createdAt, createdAt },
  }]]);
  entries.delete = (key) => {
    world.deployments.delete(key);
    return Map.prototype.delete.call(entries, key);
  };
  return entries;
}

/**
 * Publish the pair, then prepare the first PR's closure. `merged` chooses
 * how the PR closes; either way its head branch and the integration's
 * database branch stay until `removeIntegration`.
 *
 * Returns `journey` and `sibling` (the two publications), `original` (the
 * one state object every later fixture shares by reference: sandbox,
 * journal bucket, ledger, registry and Vercel deployments), the drain
 * fixture's fields and `options`, and these steps:
 * `drain()` withdraws admission, revokes every queue and records the drain;
 * `close()` closes the PR and waits past its closure second;
 * `removeIntegration()` removes the Neon branch as the integration would;
 * `cleanup()` removes every queue and resolves to the registry fixture over
 * the same state, with no delivery step retired yet.
 */
export async function firstPreviewClosure({ merged = true } = {}) {
  const { original: journey, sibling, published } = await publishPreviewPair();
  for (const { observed } of published) assert.equal(observed.state, "observed");
  const { world, pr, desired } = journey;
  const run = journey.publication.provisioned;
  const approval = journey.approvals().approvals.find((row) => row.pr_number === desired.resources.pr_number);
  const branchId = approval.neon_branch_id;
  // Neon answers a removed branch with its JSON not-found body.
  const dispatch = closingOptions(run);
  const forward = dispatch.request;
  dispatch.request = (input, init) => {
    const url = new URL(input);
    if (url.host === "console.neon.tech" && url.pathname.endsWith("/branches/" + branchId) &&
        !world.branches.has(branchId)) {
      return missing({ code: "BRANCH_NOT_FOUND", message: "branch not found" });
    }
    return forward(input, init);
  };
  const storage = drainStorageFixture(run, pr, desired, dispatch);
  const { options } = storage;
  const original = {
    mock: journey.sandbox, journals: journey.journal, ledger: journey.ledger,
    registry: originalRegistry(journey), entries: originalDeployments(journey), retained: true,
  };

  async function drain() {
    assert.deepEqual(await withdrawPreviewFrontend(options), { state: "frontend-withdrawn" });
    assert.deepEqual(await closePreviewApi(options), { state: "api-closed" });
    for (const topic of previewQueueTopics) {
      assert.deepEqual(await retirePreviewQueue(options), { state: "enqueue-revoked", topic });
    }
    assert.deepEqual(await recordPreviewDrain(options), { state: "drain-recorded" });
  }
  async function close() {
    storage.close(merged, false);
    // GitHub records closure to the second. Clean up in a later one.
    await untilClosure(Math.max(0, Date.parse(pr.closed_at) + 1 - Date.now()));
  }
  function removeIntegration() {
    assert.ok(world.branches.delete(branchId));
    world.endpoints.delete(branchId);
  }
  let removal;
  async function cleanup() {
    assert.equal(removal, undefined, "the queues are removed once");
    removal = removingQueues({ ...storage, mock: original.mock }, original.mock, original.journals);
    const closed = async () => removal;
    return registryFixture({
      number: Number(desired.resources.pr_number), merged, steps: 0,
      ready: { active: { ...original, closed }, registry: original.registry },
    });
  }
  return {
    ...storage, journey, sibling, original, approval, branchId, merged,
    drain, close, removeIntegration, cleanup,
  };
}
