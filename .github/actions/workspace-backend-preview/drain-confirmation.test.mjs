import assert from "node:assert/strict";
import { test } from "node:test";
import { buildRecordKey } from "./build-record.mjs";
import { drainReceiptKey, readConfirmedDrain, recordDrainEvidence } from "./drain-receipt.mjs";
import { drainConfirmationKey } from "./drain-record.mjs";
import {
  accessToken, bucket, desiredFor, encode, json, receiptFor, world,
} from "./drain-receipt.test-utils.mjs";
import { evidenceDigest } from "./inventory-evidence.mjs";
import {
  createDrainConfirmation, createDrainRecord, createInitialRecord, replaceStoredRecord,
} from "./record-storage-write.mjs";

const desired = desiredFor();
const key = drainReceiptKey(desired.environment_id);
const confirmation = drainConfirmationKey(desired.environment_id);
const receipt = receiptFor(desired, { observed_at: new Date(Date.now() - 3000).toISOString() });

const prepared = () => {
  const createdAt = new Date(Date.now() - 2000).toISOString();
  const confirmedAt = new Date(Date.now() + 2000).toISOString();
  const hooks = {
    metadata({ url }, { live }) {
      if (!live) return;
      const name = decodeURIComponent(url.pathname.split("/").at(-1));
      return json(200, {
        name, bucket, generation: live.generation, timeCreated: name === key ? createdAt : confirmedAt,
      });
    },
  };
  const storage = world({ hooks });
  const source = { desired, accessToken, request: storage.request };
  const confirm = (recheck = async () => true) =>
    recordDrainEvidence(source, receipt, async () => true, recheck);
  const uploads = () => storage.uploads().filter(({ url }) => url.searchParams.get("name") === confirmation);
  const read = () => readConfirmedDrain(source);
  return { ...storage, hooks, source, uploads, createdAt, confirmedAt, confirm, read,
    get generation() { return storage.at(key).live?.generation; },
  };
};

test("a confirmation pins the exact receipt bytes, generation, head, and creation order", async () => {
  const w = prepared();
  assert.equal(await w.read(), undefined);
  const approvals = [];
  assert.equal(await w.confirm(async (...args) => { approvals.push(args); return true; }), true);
  assert.deepEqual(approvals, [[]]);
  const { bytes, generation } = w.at(confirmation).live;
  const entry = JSON.parse(new TextDecoder().decode(bytes));
  assert.deepEqual(entry, {
    schema: "workspace-preview-drain-confirmation/v1",
    repository_id: receipt.repository_id,
    pr_number: receipt.pr_number,
    environment_id: receipt.environment_id,
    head_sha: receipt.head_sha,
    receipt_generation: w.generation,
    receipt_digest: evidenceDigest(receipt),
    observed_at: entry.observed_at,
  });
  assert.equal(w.uploads()[0].url.searchParams.get("ifGenerationMatch"), "0");
  assert.deepEqual(await w.read(), {
    receipt, generation: w.generation, createdAt: w.createdAt,
    confirmationGeneration: generation, confirmedAt: w.confirmedAt,
  });
  assert.equal(await w.confirm(), false);
  assert.equal(w.uploads().length, 1);
});

test("a prior observation with the same receipt digest is not a new inspection", async () => {
  const w = prepared();
  let changed = false;
  w.hooks.afterUpload = ({ key: uploaded }) => {
    if (uploaded !== confirmation) return;
    const live = w.at(confirmation).live;
    const entry = JSON.parse(new TextDecoder().decode(live.bytes));
    entry.observed_at = new Date(Date.parse(entry.observed_at) - 1).toISOString();
    live.bytes = encode(entry);
    changed = true;
  };
  assert.equal(await w.confirm(), false);
  assert.equal(changed, true);
  assert.equal(w.uploads().length, 1);
});

test("the two first-write paths never accept one another's keys or contents", async () => {
  const w = prepared();
  assert.equal(await w.confirm(), true);
  const bytes = w.at(confirmation).live.bytes;
  const sibling = drainConfirmationKey(desiredFor(43).environment_id);
  const options = { accessToken, request: w.request, authorize: async () => true };
  const start = w.calls.length;
  for (const [create, name, body] of [
    [createDrainRecord, confirmation, bytes],
    [createDrainRecord, key, bytes],
    [createDrainConfirmation, key, bytes],
    [createDrainConfirmation, sibling, bytes],
    [createDrainConfirmation, confirmation, encode(receipt)],
    [createDrainConfirmation, confirmation, new Uint8Array([...bytes, 32])],
    [createInitialRecord, confirmation, bytes],
    [createDrainConfirmation, buildRecordKey(desired.environment_id), bytes],
  ]) {
    assert.equal((await create({ ...options, key: name, bytes: body })).reason, "invalid-input");
  }
  await assert.rejects(replaceStoredRecord(w.request, accessToken, { bucket, key: confirmation }, "1", bytes));
  assert.equal(w.calls.length, start);
});

test("authority, the original receipt and empty histories are all required", async () => {
  for (const value of [false, 1, "true", undefined]) {
    const w = prepared();
    assert.equal(await w.confirm(async () => value), false);
    assert.equal(w.uploads().length, 0);
  }
  for (const name of [key, confirmation]) {
    const w = prepared();
    w.at(name).softDeleted.push("441");
    assert.equal(await w.confirm(), false);
    assert.equal(w.uploads().length, 0);
    assert.equal(await w.read(), undefined);
  }
  const w = prepared();
  w.write(key, encode(receipt));
  assert.equal(await w.confirm(), false);
  assert.equal(w.uploads().length, 0);
});

test("the receipt must still have its original generation when the confirmation key proves unused", async () => {
  const w = prepared();
  let changed = false;
  w.hooks.list = (kind, { url }) => {
    if (kind === "versions" && url.searchParams.get("prefix") === confirmation) {
      w.at(key).live.generation = "8091";
      changed = true;
    }
  };
  let approved = false;
  assert.equal(await w.confirm(async () => { approved = true; return true; }), false);
  assert.equal(changed, true);
  assert.equal(approved, false);
  assert.equal(w.uploads().length, 0);
});

test("a change during the open-PR recheck prevents the confirmation upload", async () => {
  const w = prepared();
  let called = false;
  assert.equal(await w.confirm(async () => {
    w.at(key).live.generation = "8091";
    called = true;
    return true;
  }), false);
  assert.equal(called, true);
  assert.equal(w.uploads().length, 0);
});

test("a receipt that moves after uploading the confirmation cannot be reported as recorded", async () => {
  const w = prepared();
  w.hooks.afterUpload = ({ key: uploaded }) => {
    if (uploaded === confirmation) w.at(key).live.generation = "8091";
  };
  assert.equal(await w.confirm(), false);
  assert.equal(w.uploads().length, 1);
  assert.equal(await w.read(), undefined);
});

test("a refused post-upload inspection cannot be resumed with a previously created receipt", async () => {
  const w = prepared();
  assert.equal(await w.confirm(async () => false), false);
  assert.ok(w.at(key).live);
  assert.equal(await w.confirm(), false);
  assert.equal(w.uploads().length, 0);
  assert.equal(await w.read(), undefined);
});

test("a soft-deleted confirmation invalidates the pair even when both live versions match", async () => {
  const w = prepared();
  assert.equal(await w.confirm(), true);
  assert.ok(await w.read());
  w.at(confirmation).softDeleted.push("441");
  assert.equal(await w.read(), undefined);
  assert.equal(w.uploads().length, 1);
});
