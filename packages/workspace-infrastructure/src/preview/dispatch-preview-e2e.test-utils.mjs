import { jest } from "bun:test";
import assert from "node:assert/strict";
import { previewEnvironmentState } from "../../../workspace-cloud-run/src/preview-environment.mjs";
import { approvalRecordBytes, approvalRecordKey, readPreviewApprovalRecord } from "../../../../.github/actions/workspace-backend-preview/approval-record.mjs";
import { approvalStorage } from "../../../../.github/actions/workspace-backend-preview/approval-storage.test-utils.mjs";
import { accessToken, timedRecordWorld } from "../../../../.github/actions/workspace-backend-preview/drain-receipt.test-utils.mjs";
import { repository, repositoryId } from "../../../../.github/actions/workspace-backend-preview/target.mjs";
import { dispatchRequestedPreviewE2E } from "./plan-preview-e2e.mjs";
import { requestedFlows } from "./plan-preview-e2e.test-utils.mjs";

const dispatchToken = "synthetic-actions-dispatch";
const dispatchJournalToken = "synthetic-intent-grant";
import { desiredPreviewEnvironment } from "../../../workspace-cloud-run/src/preview-environment.mjs";
import { connectionsFor } from "./verify-preview-migration.test-utils.mjs";
import { migrateRequestedPreview } from "./migrate-requested-preview.mjs";
import { migrationRequest } from "./migrate-requested-preview.test-utils.mjs";

async function completedMigration({ input, target, pr }) {
  const desired = desiredPreviewEnvironment({repository_id: repositoryId, pr_number: target.pr_number,
    head_sha: target.head_sha, head_ref: pr.head.ref});
  const m = migrationRequest({ ...input, ...connectionsFor(pr.number) }, desired);
  assert.equal((await migrateRequestedPreview(m.options)).state, "migrated");
  return m;
}

const root = "/repos/" + repository + "/";

// Tests hold the clock (test-clock.preload.ts), so move it to the second
// after the given time.
export function enterNextSecond(after) {
  const next = (Math.floor(Date.parse(after) / 1000) + 1) * 1000;
  jest.advanceTimersByTime(Math.max(0, next - Date.now()));
}

export async function dispatchFixture(coverage, journal = timedRecordWorld()) {
  const sample = coverage ?? await requestedFlows();
  const { input, history, target } = sample;
  const migrated = sample.migrated ?? await completedMigration(sample);
  const { plan, readSchema } = migrated.options.migration;
  const migration = {plan: { ...plan }, readSchema, accessToken: "separate-migration-reader"};
  const branch = { name: "main", protected: true, commit: { sha: input.env.GITHUB_WORKFLOW_SHA } };
  const hooks = {};
  const controllers = new Map();
  const view = prefix => ({ ...journal,
    uploads: () => journal.uploads().filter(call => call.url.searchParams.get("name").startsWith(prefix)),
  });
  const intents = view("preview-e2e-dispatches/"), starts = view("preview-e2e-starts/");
  const decisions = [];
  const posts = [];
  const approval = async decision => {
    decisions.push(decision);
    if (hooks.approve) return hooks.approve(decision, decisions.length);
    return true;
  };
  const request = async (target,init) => {
    const url = new URL(target);
    const auth = init.headers?.Authorization;
    if (auth === "Bearer " + migration.accessToken) {
      assert.equal(init.method, "GET");
      assert.equal(url.host, "storage.googleapis.com");
      return migrated.records.request(target, { ...init,
        headers: { ...init.headers, Authorization: "Bearer " + accessToken },
      });
    }
    if (auth === "Bearer " + dispatchJournalToken) {
      assert.equal(url.host, "storage.googleapis.com");
      const name = url.searchParams.get("prefix") ?? url.searchParams.get("name");
      const key = name ?? decodeURIComponent(url.pathname.split("/o/")[1] ?? "");
      const starting = key.startsWith("preview-e2e-starts/");
      if (key) assert.ok(starting || key.startsWith("preview-e2e-dispatches/"));
      const answer = await journal.request(target,{
        ...init, headers: { ...init.headers, Authorization: "Bearer " + accessToken },
      });
      if (starting) {
        if (init.method === "POST") return await hooks.started?.() ?? answer;
        return await hooks.startRead?.(url) ?? answer;
      }
      if (init.method === "POST") return await hooks.stored?.() ?? answer;
      return await hooks.journalRead?.(url) ?? answer;
    }
    if (url.hostname === "api.github.com" && url.pathname === root + "branches/main") {
      assert.equal(init.method, "GET");
      return await hooks.branch?.() ?? Response.json(branch);
    }
    if (url.hostname === "api.github.com" && !url.pathname.endsWith("/approvals")) {
      const match = /^actions\/runs\/(\d+)(?:\/attempts\/1)?$/.exec(url.pathname.slice(root.length));
      if (match && controllers.has(match[1])) {
        assert.equal(init.method ?? "GET", "GET");
        return Response.json(controllers.get(match[1]));
      }
    }
    if (auth !== "Bearer " + dispatchToken) return input.request(target,init);
    assert.equal(url.href, "https://api.github.com" + root + "actions/workflows/987/dispatches");
    assert.equal(init.method,"POST");
    const body = JSON.parse(init.body);
    posts.push(body);
    const answer = await hooks.send?.(body);
    if (answer) return answer;
    const { run } = history.make({ state: "running", flows: body.inputs.flows });
    const now = new Date().toISOString().slice(0,19) + "Z";
    run.created_at = run.run_started_at = run.updated_at = now;
    await hooks.sent?.(run);
    return Response.json({
      workflow_run_id: run.id, run_url: "https://api.github.com" + root + "actions/runs/" + run.id,
      html_url: "https://github.com/" + repository + "/actions/runs/" + run.id,
    });
  };
  const env = { ...input.env };
  const options = { ...input, migration, env, request, dispatchToken, dispatchJournalToken, authorizeDispatch:approval };
  const saved = records => (index = 0) => {
    const name = records.uploads()[index].url.searchParams.get("name");
    const stored = journal.at(name);
    return { name, stored, entry: JSON.parse(new TextDecoder().decode(stored.live.bytes)) };
  };
  return { ...sample, options, migrated, target, branch, controllers, dispatchHooks:hooks, journal: intents, starts,
    journalStore: journal, decisions, posts, record: saved(intents), started: saved(starts) };
}

// GitHub timestamps have second precision. The new attempt must be
// distinguishable from the preceding completion in both listings.
export async function dispatchAfterPreviousRun(fixture) {
  const previous = fixture.history.records.at(-1)?.run;
  if (previous) enterNextSecond(previous.updated_at);
  const result = await dispatchRequestedPreviewE2E(fixture.options);
  assert.equal(result.state, "dispatched");
  return result;
}

export async function completeConfirmedRun(fixture, { state = "passed" } = {}) {
  const result = await dispatchAfterPreviousRun(fixture);
  const { run, jobs } = fixture.history.records.at(-1);
  run.status = "completed";
  run.conclusion = state === "failed" ? "failure" : "success";
  if (state === "failed") {
    jobs.pop();
    jobs.at(-1).conclusion = "failure";
  }
  for (const job of jobs) {
    job.started_at = run.run_started_at;
    job.completed_at = run.updated_at;
  }
  const activeRunId = fixture.options.env.GITHUB_RUN_ID;
  const current = fixture.controllers.get(activeRunId) ?? fixture.sample.run.candidate.run;
  const completed = { ...current, id: Number(activeRunId), status: "completed", conclusion: "success" };
  fixture.controllers.set(activeRunId, completed);
  const nextId = Number(activeRunId) + 1;
  const next = { ...completed, id: nextId, status: "in_progress", conclusion: null };
  fixture.controllers.set(String(nextId), next);
  fixture.options.env.GITHUB_RUN_ID = String(nextId);
  fixture.sample.run.lease.run_id = String(nextId);
  fixture.sample.run.lease.run_attempt = "1";
  return { result, run, jobs, controller: completed, nextController: next };
}

export async function updateApprovalLedger(fixture, interruption) {
  const { options, sample } = fixture;
  const before = await readPreviewApprovalRecord({
    request: options.request,
    accessToken: options.approvalAccessToken,
  });
  assert.ok(before);
  const own = before.approvals.find((row) => row.pr_number === String(fixture.pr.number));
  assert.ok(own);
  const sibling = {
    ...own,
    pr_number: "222",
    head_ref: "synthetic-sibling",
    head_sha: "b".repeat(40),
    vercel_deployment_id: "dpl_syntheticsibling",
    neon_branch_id: "br-synthetic-sibling",
  };
  const ledger = approvalStorage({ bucket: previewEnvironmentState.bucket, key: approvalRecordKey });
  const put = (rows, generation) => {
    const bytes = approvalRecordBytes(rows);
    assert.ok(bytes);
    return ledger.put(bytes, generation);
  };
  put(before.approvals, before.generation);
  if (interruption === "removed") put([sibling]);
  if (interruption === "replaced") put([{ ...own, vercel_deployment_id: "dpl_otherdeployment" }]);
  const after = put([own, sibling]);
  if (interruption === "unreadable") ledger.versions[0].state = "soft-deleted";
  const prior = sample.hooks.read;
  sample.hooks.read = (url, init) => {
    if (url.hostname === "storage.googleapis.com") {
      if (url.pathname.endsWith("/o/" + encodeURIComponent(approvalRecordKey))) return ledger.object(url);
      if (url.searchParams.get("prefix") === approvalRecordKey) return ledger.listing(url);
    }
    return prior?.(url, init);
  };
  return { ledger, after };
}
