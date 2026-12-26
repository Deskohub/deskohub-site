import assert from "node:assert/strict";
import {
  accessToken, timedRecordWorld,
} from "../../../../.github/actions/workspace-backend-preview/drain-receipt.test-utils.mjs";
import { previewMigrationKey } from "../../../../.github/actions/workspace-backend-preview/preview-migration-journal.mjs";
import { evidenceDigest } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { migrationFixture } from "./verify-preview-migration.test-utils.mjs";

// A fake writer and an immutable bucket shared by successive requests.
// SQL stays inside a trusted local adapter in the PostgreSQL test.
export function migrationRequest(input, target, records = timedRecordWorld()) {
  const { request } = input;
  const journal = "separate-migration-writer";
  const hooks = {};
  const uploads = [];
  const decisions = [];
  const applied = [];
  const reads = [];
  const key = phase => previewMigrationKey(target.environment_id, target.version.head_sha, phase);
  const object = phase => records.at(key(phase));
  const entry = phase => JSON.parse(new TextDecoder().decode(object(phase).live.bytes));
  const plan = {
    plan_digest: evidenceDigest({ head: target.version.head_sha, change: "add a column" }),
    before_digest: evidenceDigest({ schema: "before" }),
    after_digest: evidenceDigest({ schema: "after" }),
  };
  const writer = { schema: plan.before_digest };
  const before = async permission => {
    assert.ok(Object.isFrozen(permission));
    decisions.push(permission);
    return hooks.decision ? hooks.decision(permission) : true;
  };
  const readSchema = async permission => {
    assert.ok(Object.isFrozen(permission));
    reads.push(permission);
    return hooks.read ? hooks.read(permission) : { writer_endpoint: permission.writer_endpoint, schema_digest: writer.schema };
  };
  const apply = async (permission, recheck) => {
    assert.ok(Object.isFrozen(permission));
    await hooks.atWriter?.();
    if (!await recheck()) return;
    applied.push(permission);
    writer.schema = plan.after_digest;
    const answer = { writer_endpoint: permission.writer_endpoint, plan_digest: permission.plan_digest,
      before_digest: permission.before_digest, after_digest: writer.schema };
    return hooks.afterApply ? hooks.afterApply(answer, recheck) : answer;
  };
  const transport = async (url, init) => {
    if (init.headers?.Authorization !== "Bearer " + journal) return request(url, init);
    const upload = init.method === "POST";
    const phase = upload && JSON.parse(new TextDecoder().decode(init.body)).intent_digest ? "confirmed" : "intent";
    if (upload) {
      uploads.push(phase);
      await hooks.beforeUpload?.(phase);
    }
    const result = await records.request(url, { ...init, headers: { ...init.headers, Authorization: "Bearer " + accessToken } });
    if (upload) await hooks.afterUpload?.(phase);
    return result;
  };
  const options = { ...input, request: transport, migration: { plan: { ...plan }, accessToken: journal,
    readSchema, authorize: before, apply } };
  return { options, hooks, plan, writer, uploads, applied, decisions, reads, entry, object, records };
}

export async function freshMigration(number = 1) {
  const published = await migrationFixture().start(number);
  return { ...published, ...migrationRequest(published.options, published.run.desired) };
}
