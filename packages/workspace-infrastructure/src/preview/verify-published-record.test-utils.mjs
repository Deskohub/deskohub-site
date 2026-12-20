import assert from "node:assert/strict";
import { previewEnvironmentState } from "@deskohub/workspace-cloud-run/preview-environment";
import {
  approvalRecordBytes,
  approvalRecordKey,
} from "../../../../.github/actions/workspace-backend-preview/approval-record.mjs";
import { approvalStorage } from "../../../../.github/actions/workspace-backend-preview/approval-storage.test-utils.mjs";
import { approvedRollout } from "../../../../.github/actions/workspace-backend-preview/queue-retirement-inventory.mjs";
import { admitPreviewRecord, provisionPreviewRecord } from "./provision-preview-record.mjs";
import { provisionWorld } from "./provision-preview-record.test-utils.mjs";

const bucket = previewEnvironmentState.bucket;
const bucketUrl = `https://storage.googleapis.com/storage/v1/b/${bucket}`;
const objectUrl = `${bucketUrl}/o/${encodeURIComponent(approvalRecordKey)}`;
export const approvalAccessToken = "synthetic-approval-reader";

// The approved row of a different PR in the same ledger.
export const siblingOf = (approval) => ({
  ...approval,
  pr_number: String(Number(approval.pr_number) + 70),
  head_ref: `feat/pr-${Number(approval.pr_number) + 70}`,
  vercel_deployment_id: "dpl_Sibling",
  neon_branch_id: "br-sibling",
});

// The same deployment's bindings with another approved deployment ID.
export const bindingsFor = (bindings, desired, vercel_deployment_id) => {
  const approval = { ...bindings.approval, vercel_deployment_id };
  const { build_generation: generation, image_digest } = bindings.rollout;
  return { ...bindings, approval, rollout: approvedRollout(desired, { generation }, approval, image_digest) };
};

/**
 * A versioned approval ledger read only through its own token. Every
 * request must be a GET. Answers bucket, listing, metadata and media.
 */
const approvalLedger = () => {
  const storage = approvalStorage({ bucket, key: approvalRecordKey });
  const request = async (input, init) => {
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
    const url = new URL(input);
    const path = url.origin + url.pathname;
    if (path === bucketUrl) return Response.json({ name: bucket, projectNumber: "759037106024" });
    if (path === `${bucketUrl}/o`) return storage.listing(url);
    assert.equal(path, objectUrl);
    return storage.object(url);
  };
  return { storage, request };
};

/**
 * One PR's deployment, provisioned and admitted through the real offline
 * installer, then frozen for a later read-only verification. `history`
 * lists further ledger contents after the original generation, given the
 * approved row and a sibling's row. `admit: false` stops at services.
 */
export async function publishedRecordWorld({ previous = false, admit = true, history } = {}) {
  const world = await provisionWorld(previous);
  const { install, admittedFrom, sample, mock, first } = world;
  const prepared = await provisionPreviewRecord(install);
  assert.equal(prepared.state, "record-prepared");
  const admitted = admit ? await admitPreviewRecord(admittedFrom(prepared)) : undefined;
  if (admit) assert.equal(admitted.state, "record-admitted");

  const { approval } = sample.input.bindings;
  const sibling = siblingOf(approval);
  const ledger = approvalLedger();
  const original = ledger.storage.put(
    approvalRecordBytes([approval, sibling]),
    sample.input.approvalGeneration
  );
  const later = (history ?? (() => [[sibling, approval], [approval]]))(approval, sibling);
  for (const approvals of later) {
    const bytes = approvalRecordBytes(approvals);
    assert.ok(bytes);
    ledger.storage.put(bytes);
  }

  const calls = [];
  const current = { calls: [], decide: undefined };
  const forward = install.installation.request;
  const request = async (url, init) => {
    const ledgerRead = new Headers(init.headers).get("authorization") === `Bearer ${approvalAccessToken}`;
    calls.push({ method: init.method ?? "GET", url: String(url), ledger: ledgerRead });
    if (current.request) await current.request(url, init);
    return ledgerRead ? ledger.request(url, init) : forward(url, init);
  };
  const stillCurrent = async (...args) => {
    current.calls.push(args);
    return current.decide ? current.decide(current.calls.length) : true;
  };
  const { desired, bindings, deploymentOrigin, sandboxAccessToken, bindingJournalToken } = sample.input;
  const input = {
    desired,
    bindings,
    deploymentOrigin,
    approvalGeneration: ledger.storage.live().generation,
    sandboxAccessToken,
    bindingJournalToken,
    approvalAccessToken,
    request,
    stillCurrent,
  };
  const writes = () => ({
    provider: mock.writes.length,
    installation: sample.writes.length,
    journal: sample.journal.uploads().length,
    ledger: ledger.storage.versions.length,
    rows: structuredClone([...first.rows]),
    unsafe: calls.filter(({ method }) => method !== "GET").length,
  });
  return { ...world, prepared, admitted, ledger, original, input, calls, current, writes };
}
