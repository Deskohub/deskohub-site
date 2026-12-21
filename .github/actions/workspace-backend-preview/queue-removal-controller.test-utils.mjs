// Synthetic offline fixtures for queue-removal-controller tests.
// Every token, record and provider response is synthetic; nothing reaches a
// real cloud provider or the network.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import {
  previewQueueEnqueuers,
  previewQueueLogicalIds,
  previewQueueTopics,
  previewRecordStack,
  previewServiceLogicalIds,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { recordPreviewDrain } from "./drain-controller.mjs";
import { drainConfirmationKey, drainReceiptKey } from "./drain-record.mjs";
import {
  accessToken as journalWorldToken,
  bucket as stateBucket,
  encode,
  json,
  sha,
  world as recordWorld,
} from "./drain-receipt.test-utils.mjs";
import { evidenceDigest } from "./inventory-evidence.mjs";
import { previewStagePrefix, previewStateKey } from "./preview-state.mjs";
import { concurrentPreviews } from "./provider-inventory.test-utils.mjs";
import { queueRemovalKey } from "./queue-removal-journal.mjs";
import { finishQueueMarker, removeNextQueue } from "./queue-removal-controller.mjs";
import { queueName } from "./queue.test-utils.mjs";
import { closedServicePolicy } from "./service-grants.test-utils.mjs";
import { setupResponse } from "./sandbox-setup.test-utils.mjs";
import { repository } from "./target.mjs";

const isWriteCall = (url, method) => {
  if (method === "GET") return false;
  if (method === "POST" && url.pathname.endsWith(":getIamPolicy")) return false;
  return true;
};

const metadataFromObserved = ({ url }, entry) => {
  if (!entry.live) return;
  const name = decodeURIComponent(url.pathname.split("/").at(-1));
  const { observed_at } = JSON.parse(new TextDecoder().decode(entry.live.bytes));
  return json(200, { bucket: stateBucket, name, generation: entry.live.generation, timeCreated: observed_at });
};

const createTrackedWorlds = () => ({
  drainStore: recordWorld({ hooks: { metadata: metadataFromObserved } }),
  journalStore: recordWorld({ hooks: { metadata: metadataFromObserved } }),
});

const syntheticApply = (queues, desired, { interrupt = false, conflict = false } = {}) =>
  async ({ generations, remaining, authorize, recheck }) => {
    const [topic] = remaining;
    const logicalId = previewQueueLogicalIds[topic];
    const rowKey = previewStateKey(desired.environment_id, logicalId);
    const leaseKey = `${previewStagePrefix(desired.environment_id)}__lease__.json`;
    const currentRow = queues.objects.get(rowKey);
    assert.ok(currentRow, `expected queue row for ${topic}`);
    queues.putObject(leaseKey, { token: "synthetic-apply-lease", expiresAt: Date.now() + 60_000 });
    try {
      queues.putObject(rowKey, { ...structuredClone(currentRow.body), status: "deleting" });
      if ((await authorize(() => true)) !== true) return undefined;
      if ((await recheck()) !== true) return undefined;
      const fullName = queueName(desired, topic);
      if (interrupt) {
        if (!conflict) {
          queues.queues.delete(fullName);
          queues.queuePolicies.delete(fullName);
        }
        return undefined;
      }
      queues.queues.delete(fullName);
      queues.queuePolicies.delete(fullName);
      queues.objects.delete(rowKey);
      const nextGenerations = { ...generations };
      delete nextGenerations[logicalId];
      return { generations: nextGenerations };
    } finally {
      queues.objects.delete(leaseKey);
    }
  };

const syntheticFinish = (queues, desired) =>
  async ({ generations, remaining, authorize, recheck }) => {
    const [topic] = remaining;
    const rowKey = previewStateKey(desired.environment_id, previewQueueLogicalIds[topic]);
    const leaseKey = `${previewStagePrefix(desired.environment_id)}__lease__.json`;
    queues.putObject(leaseKey, { token: "synthetic-finish-lease", expiresAt: Date.now() + 60_000 });
    try {
      if ((await authorize(() => true)) !== true) return undefined;
      if ((await recheck(() => true)) !== true) return undefined;
      queues.objects.delete(rowKey);
      return { generations };
    } finally {
      queues.objects.delete(leaseKey);
    }
  };

const makeClosedCredentials = ({ GH_TOKEN, NEON_API_KEY }) => ({ GH_TOKEN, NEON_API_KEY });

// Keep the receipt, removal journal and run transition identical for
// first deployments and replacements. Only the provider inventory varies.
async function queueReview({
  options, initialRun, desired, queues, branches, drainStore, journalStore,
  receiptAccessToken, journalAccessToken, read, journals = {},
}) {
  const runMap = new Map([[String(initialRun.id), initialRun]]);
  let activeRun = initialRun;
  const state = {
    stopped: true,
    approveReview: true,
    leaseHeld: true,
  };
  const hooks = {};
  const calls = [];
  const writes = [];
  const stopCalls = [];
  const coordinatorCalls = [];

  const request = async (input, init = {}) => {
    const url = new URL(input);
    const method = init.method ?? "GET";
    calls.push({ host: url.hostname, method });
    if (isWriteCall(url, method)) writes.push({ url, method });
    const override = await hooks.intercept?.(url, init);
    if (override) return override;
    const auth = new Headers(init.headers).get("authorization");
    if (auth === `Bearer ${receiptAccessToken}`) {
      return drainStore.request(input, {
        ...init,
        headers: { ...init.headers, Authorization: `Bearer ${journalWorldToken}` },
      });
    }
    if (auth === `Bearer ${journalAccessToken}`) {
      return journalStore.request(input, {
        ...init,
        headers: { ...init.headers, Authorization: `Bearer ${journalWorldToken}` },
      });
    }
    if (url.hostname === "api.github.com") {
      if (url.pathname.endsWith("/approvals")) {
        if (!state.approveReview) return Response.json([]);
      }
      const runMatch = /^\/repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)(?:\/attempts\/(\d+))?$/.exec(url.pathname);
      if (runMatch) {
        const found = runMap.get(runMatch[1]);
        if (found) return Response.json(structuredClone(found));
      }
    }
    if (url.hostname === "console.neon.tech" && !url.pathname.endsWith("/branches")) {
      const branchId = url.pathname.split("/branches/")[1]?.split("/")[0];
      if (branchId && !branches.has(branchId)) {
        return Response.json({ code: "BRANCH_NOT_FOUND", message: "branch not found" }, { status: 404 });
      }
    }
    return read(input, init, url, method);
  };

  const connectCoordinator = async () => {
    coordinatorCalls.push(activeRun.id);
    const client = await options.connectCoordinator();
    const origQuery = client.query.bind(client);
    client.query = async (sql, values) => {
      const res = await origQuery(sql, values);
      if (Array.isArray(values) && values.length === 2) {
        if (!state.leaseHeld) return { rows: [] };
        return { rows: res.rows.map(row => ({ ...row, run_id: String(activeRun.id) })) };
      }
      return res;
    };
    return client;
  };

  const verifyPublishersStopped = async function (target) {
    assert.equal(this, undefined);
    assert.equal(arguments.length, 1);
    assert.ok(Object.isFrozen(target));
    stopCalls.push(target);
    return hooks.stopped ? hooks.stopped(target) : state.stopped;
  };

  const currentEnv = () => ({
    ...options.env,
    GITHUB_RUN_ID: String(activeRun.id),
    GITHUB_RUN_ATTEMPT: String(activeRun.run_attempt),
    GITHUB_SHA: activeRun.head_sha,
    GITHUB_WORKFLOW_SHA: activeRun.head_sha,
  });


  const readers = () => ({
    env: currentEnv(),
    credentials: makeClosedCredentials(options.credentials),
    workflowId: options.workflowId,
    neonProjectId: options.neonProjectId,
    request,
    connectCoordinator,
    approvalAccessToken: options.approvalAccessToken,
    sandboxAccessToken: options.sandboxAccessToken,
    receiptAccessToken,
    verifyPublishersStopped,
    ...journals,
  });
  assert.deepEqual(await recordPreviewDrain({
    ...readers(), credentials: options.credentials, authorizeDrain: async () => true,
  }), { state: "drain-recorded" });
  const inspectionInput = (overrides = {}) => ({ ...readers(), journalAccessToken, ...overrides });

  const writerInput = (overrides = {}) => ({
    ...inspectionInput(),
    authorizeQueueRemoval: async () => true,
    authorizeMarkerCleanup: async () => true,
    ...overrides,
  });

  const removeNext = (overrides = {}) =>
    removeNextQueue(writerInput(overrides), syntheticApply(queues, desired));

  const interruptNext = async ({ conflict = false } = {}) => {
    const priorRun = activeRun;
    const beforeResult = await removeNextQueue(
      writerInput(),
      syntheticApply(queues, desired, { interrupt: true, conflict }),
    );
    assert.equal(beforeResult.state, "unknown");
    const topic = previewQueueTopics.find((t) => {
      const row = queues.objects.get(previewStateKey(desired.environment_id, previewQueueLogicalIds[t]));
      return row?.body?.status === "deleting";
    });
    assert.ok(topic, "expected deleting marker row after interruption");
    const marker = queues.objects.get(previewStateKey(desired.environment_id, previewQueueLogicalIds[topic]));
    return { topic, marker, priorRun };
  };

  const advanceRun = ({
    priorStatus = "completed",
    priorConclusion = "failure",
    priorAttempt = 1,
    headSha = sha("e"),
  } = {}) => {
    const previous = activeRun;
    previous.status = priorStatus;
    previous.conclusion = priorConclusion;
    previous.run_attempt = priorAttempt;
    const nextId = previous.id + 1000;
    const nextRun = {
      ...structuredClone(previous),
      id: nextId,
      run_attempt: 1,
      head_sha: headSha,
      status: "in_progress",
      conclusion: null,
    };
    runMap.set(String(nextId), nextRun);
    activeRun = nextRun;
    return { previous, nextRun };
  };

  const finishMarker = (overrides = {}) =>
    finishQueueMarker(writerInput(overrides), syntheticFinish(queues, desired));

  const clearHistory = () => {
    calls.length = 0;
    writes.length = 0;
    stopCalls.length = 0;
    coordinatorCalls.length = 0;
  };

  clearHistory();

  return {
    desired, state, hooks, calls, writes, stopCalls, coordinatorCalls, clearHistory,
    get activeRun() { return activeRun; },
    inspectionInput, removeNext, interruptNext, advanceRun, finishMarker,
  };
}

/**
 * Fast synthetic closed-and-drained standalone initial preview fixture with two
 * independent PRs sharing the same approval ledger and state bucket.
 */
export async function standaloneQueueRemovalFixture({
  merged = true,
  database = "absent",
} = {}) {
  const { suite, services, queues, runs } = concurrentPreviews();
  const { drainStore, journalStore } = createTrackedWorlds();

  const preparePr = async (index, prMerged, prDatabase) => {
    const item = runs[index];
    const { desired, frontend, invokers, queueGrants, options, candidate } = item;
    const prNumber = Number(desired.resources.pr_number);
    const pr = suite.world.prs.get(prNumber);
    const approval = suite.approvals[index];
    const receiptAccessToken = `synthetic-standalone-receipt-${prNumber}`;
    const journalAccessToken = `synthetic-standalone-journal-${prNumber}`;

    // Pin initial deployment generations (generation 1, database secret version 1).
    for (const [role, { service, revision }] of Object.entries(item.deployed)) {
      service.generation = "1";
      service.observedGeneration = "1";
      const row = queues.objects.get(previewStateKey(desired.environment_id, previewServiceLogicalIds[role]));
      if (row) row.body.attr.generation = "1";
      const dbEnv = revision.containers[0].env.find((entry) => entry.name === "DATABASE_URL");
      if (dbEnv?.valueSource?.secretKeyRef) dbEnv.valueSource.secretKeyRef.version = "1";
    }
    // Populate empty direct policies for every foundation account (preserving tasks-invoker bindings).
    for (const account of item.accounts.values()) {
      const email = account.live.email;
      queues.invokerPolicies.set(email, { ...queues.invokerPolicies.get(email), etag: "AgME" });
    }
    // Withdraw frontend, close API, revoke all queue enqueuer grants.
    queues.objects.delete(frontend.key);
    queues.invokerPolicies.set(frontend.email, { etag: "AgMF" });
    queues.objects.delete(invokers.api.key);
    delete item.deployed.api.policy.bindings;
    Object.assign(item.deployed.api.policy, closedServicePolicy());
    for (const [topicIndex, topic] of previewQueueTopics.entries()) {
      for (const account of previewQueueEnqueuers[topic]) {
        queues.objects.delete(queueGrants[topic][account]);
      }
      queues.queuePolicies.set(queueName(desired, topic), { version: 1, etag: `BwE${topicIndex}AA==` });
    }

    const read = async (input, init, url, method) => {
      if (url.hostname === "run.googleapis.com" && method === "GET") {
        if (url.pathname.endsWith("/services")) {
          return Response.json({
            services: runs.flatMap((entry) =>
              Object.values(entry.deployed).map(({ service }) => ({ name: service.name, labels: service.labels })),
            ),
          });
        }
        if (url.pathname.endsWith("/services/-/revisions")) {
          return Response.json({
            revisions: runs.flatMap((entry) =>
              Object.values(entry.deployed).map(({ revision }) => ({ name: revision.name, labels: revision.labels })),
            ),
          });
        }
      }
      if (url.hostname === "cloudresourcemanager.googleapis.com" && method === "GET") {
        const reply = setupResponse(url, method);
        if (reply) return reply;
      }
      if (url.hostname === "iam.googleapis.com" && method === "GET" && url.pathname.endsWith("/serviceAccounts")) {
        return Response.json({
          accounts: runs.flatMap((entry) => [...entry.accounts.values()].map(({ live }) => live)),
        });
      }
      if (url.hostname === "secretmanager.googleapis.com") {
        if (method === "GET" && url.pathname.endsWith("/secrets")) {
          return Response.json({
            secrets: runs.map((entry) => ({ name: entry.secret.live.name })),
          });
        }
        const dbPath = `/v1/projects/${desired.resources.project}/secrets/${desired.environment_id}-database`;
        const dbVersion = {
          name: `${item.secret.live.name}/versions/1`,
          ...item.metadata,
          clientSpecifiedPayloadChecksum: true,
        };
        if (url.pathname === `${dbPath}/versions` || url.pathname === `/v1/${item.secret.live.name}/versions`) {
          return Response.json({ versions: [dbVersion] });
        }
        if (url.pathname === `${dbPath}/versions/1` || url.pathname === `/v1/${item.secret.live.name}/versions/1`) {
          return Response.json(dbVersion);
        }
      }
      if (url.hostname === "storage.googleapis.com") {
        const setupReply = setupResponse(url, method);
        if (setupReply) return setupReply;
        const prefix = url.searchParams.get("prefix") ?? "";
        if (prefix.startsWith(`${previewRecordStack}/`)) {
          return Response.json({});
        }
      }
      return options.request(input, init);
    };
    const controller = await queueReview({
      options, initialRun: candidate.run, desired, queues, branches: suite.world.branches,
      drainStore, journalStore, receiptAccessToken, journalAccessToken, read,
    });

    // Backdate drain receipt + confirmation by 60s and close the PR 30s ago.
    const rKey = drainReceiptKey(desired.environment_id);
    const cKey = drainConfirmationKey(desired.environment_id);
    const earlier = new Date(Date.now() - 60_000).toISOString();
    const receiptEntry = drainStore.at(rKey);
    const receiptBody = { ...JSON.parse(new TextDecoder().decode(receiptEntry.live.bytes)), observed_at: earlier };
    receiptEntry.live.bytes = encode(receiptBody);
    const confEntry = drainStore.at(cKey);
    const confBody = {
      ...JSON.parse(new TextDecoder().decode(confEntry.live.bytes)),
      receipt_digest: evidenceDigest(receiptBody),
      observed_at: earlier,
    };
    confEntry.live.bytes = encode(confBody);

    const closedAt = new Date(Date.now() - 30_000).toISOString().replace(/\.\d+Z$/, "Z");
    Object.assign(pr, { state: "closed", closed_at: closedAt, merged: prMerged, merged_at: prMerged ? closedAt : null });
    if (prDatabase === "absent") suite.world.branches.delete(approval.neon_branch_id);

    return {
      ...controller, pr, approval, item,
      get activeRun() { return controller.activeRun; },
      journalEntry: topic => journalStore.at(queueRemovalKey(desired.environment_id, topic)),
      drainEntry: () => drainStore.at(rKey),
      confirmationEntry: () => drainStore.at(cKey),
      rowKey: topic => previewStateKey(desired.environment_id, previewQueueLogicalIds[topic]),
      queueName: topic => queueName(desired, topic),
    };
  };

  const primary = await preparePr(0, merged, database);
  const sibling = await preparePr(1, false, "present");
  return { suite, services, queues, drainStore, journalStore, primary, sibling };
}
