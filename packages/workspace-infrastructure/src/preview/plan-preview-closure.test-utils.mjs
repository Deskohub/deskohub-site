import { previewQueueEnqueuerLogicalId, previewQueueEnqueuers, previewQueueLogicalIds, previewQueueTopics, previewRecordStack } from "@deskohub/workspace-cloud-run/preview-environment";
import { drainConfirmationKey, drainConfirmationSchema, drainReceiptKey, drainReceiptSchema } from "../../../../.github/actions/workspace-backend-preview/drain-record.mjs";
import { accessToken as journalAccessToken, world as recordWorld } from "../../../../.github/actions/workspace-backend-preview/drain-receipt.test-utils.mjs";
import { evidenceDigest } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { previewStateKey } from "../../../../.github/actions/workspace-backend-preview/preview-state.mjs";
import { bucket, queueName, repositoryId } from "../../../../.github/actions/workspace-backend-preview/queue.test-utils.mjs";

import {
  controller,
  fixture,
  workflowId,
} from "../../../../.github/actions/workspace-backend-preview/closure-inventory.test-utils.mjs";

import { closureReaderInput } from "./preview-review.test-utils.mjs";

/**
 * Fast synthetic closed-and-drained preview fixture for deterministic tests of
 * waits, alerts, drain timestamps, stage faults, input guards, and drift
 * without repeating a full Alchemy run per case.
 */
export function closedPreviewFixture({
  prNumber = 17,
  merged = false,
  database = "present",
} = {}) {
  const suite = fixture();
  const { world, records, approvals, pulls, branches } = suite;
  const target = suite.add(prNumber, merged);
  const { desired, row: approvalRow, build, pull } = target;
  if (database === "absent") branches.delete(approvalRow.neon_branch_id);
  const { env, run, lease, readers } = controller(suite, target);
  const input = closureReaderInput(readers());
  const pr = approvalRow.pr_number;
  const headSha = approvalRow.head_sha;
  // Start with all initial queues intact, empty, and direct enqueue grants withdrawn.
  for (const topic of previewQueueTopics) {
    const name = queueName(desired, topic);
    world.queuePolicies.set(name, { version: 1, etag: "AQID", bindings: [] });
    for (const role of previewQueueEnqueuers[topic]) {
      const logicalId = previewQueueEnqueuerLogicalId(
        previewQueueLogicalIds[topic],
        role
      );
      world.objects.delete(previewStateKey(desired.environment_id, logicalId));
    }
  }

  const receiptObservedAt = "2026-12-01T09:59:50.000Z";
  const receiptCreatedAt = "2026-12-01T09:59:51.000Z";
  const confirmationObservedAt = "2026-12-01T09:59:52.000Z";
  const confirmationCreatedAt = "2026-12-01T09:59:53.000Z";

  const receiptKey = drainReceiptKey(desired.environment_id);
  const confirmationKey = drainConfirmationKey(desired.environment_id);
  const timestamps = {
    receipt: receiptCreatedAt,
    confirmation: confirmationCreatedAt,
  };
  const drainStore = recordWorld({
    hooks: {
      metadata: async ({ url }, entry) => {
        if (!entry.live) return;
        const name = decodeURIComponent(url.pathname.split("/").at(-1));
        const timeCreated =
          name === confirmationKey
            ? timestamps.confirmation
            : timestamps.receipt;
        return Response.json({
          bucket,
          name,
          generation: entry.live.generation,
          timeCreated,
        });
      },
    },
  });

  const setDrain = ({
    receiptOverrides = {},
    confirmationOverrides = {},
    receiptTime = receiptCreatedAt,
    confirmationTime = confirmationCreatedAt,
  } = {}) => {
    timestamps.receipt = receiptTime;
    timestamps.confirmation = confirmationTime;
    const receipt = {
      schema: drainReceiptSchema,
      repository_id: String(repositoryId),
      pr_number: pr,
      environment_id: desired.environment_id,
      head_sha: headSha,
      approval_digest: evidenceDigest(approvalRow),
      build_generation: build.generation,
      evidence_digest: "e".repeat(64),
      workflow_id: workflowId,
      run_id: String(run.id),
      run_attempt: "1",
      controller_sha: run.head_sha,
      observed_at: receiptObservedAt,
      ...receiptOverrides,
    };
    const receiptEntry = drainStore.at(receiptKey);
    receiptEntry.live = {
      generation: "701",
      bytes: new TextEncoder().encode(JSON.stringify(receipt)),
    };
    receiptEntry.noncurrent.length = 0;
    receiptEntry.softDeleted.length = 0;

    const confirmation = {
      schema: drainConfirmationSchema,
      repository_id: String(repositoryId),
      pr_number: pr,
      environment_id: desired.environment_id,
      head_sha: headSha,
      receipt_generation: "701",
      receipt_digest: evidenceDigest(receipt),
      observed_at: confirmationObservedAt,
      ...confirmationOverrides,
    };
    const confirmationEntry = drainStore.at(confirmationKey);
    confirmationEntry.live = {
      generation: "702",
      bytes: new TextEncoder().encode(JSON.stringify(confirmation)),
    };
    confirmationEntry.noncurrent.length = 0;
    confirmationEntry.softDeleted.length = 0;
    return { receipt, confirmation };
  };
  setDrain();

  // The two standalone provider fixtures use the same test identity.
  // Route the planner's dedicated journal reader to the drain store only.
  const receiptAccessToken = "synthetic-closure-journal-reader";
  const request = async (target, init) => {
    const url = new URL(target);
    if (url.hostname === "storage.googleapis.com") {
      const auth = new Headers(init.headers).get("authorization");
      if (auth === 'Bearer ' + receiptAccessToken)
        return drainStore.request(target, {
          ...init,
          headers: { ...init.headers, Authorization: "Bearer " + journalAccessToken },
        });
      const prefix = url.searchParams.get("prefix") ?? "";
      if (prefix.startsWith(`${previewRecordStack}/`)) {
        const items = [...world.objects.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .map(([name, entry]) => ({ name, generation: entry.generation }));
        return Response.json(items.length ? { items } : {});
      }
    }

    return input.request(target, init);
  };
  const options = { ...input, request, receiptAccessToken };

  return {
    world,
    desired,
    approvalRow,
    approvals,
    records,
    build,
    pull,
    pulls,
    branches,
    run,
    env,
    lease,
    setLeaseHeld: (value) => {
      lease.acquired = value;
    },
    drainStore,
    receiptKey,
    confirmationKey,
    timestamps,
    setDrain,
    options,
  };
}
