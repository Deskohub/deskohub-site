import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  desiredPreviewEnvironment,
  previewEnvironmentId,
  previewEnvironmentState,
  previewSandboxProjectNumber,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { approvalRecordBytes, approvalRecordKey } from "./approval-record.mjs";
import { approvalStorage } from "./approval-storage.test-utils.mjs";
import { accessToken as worldToken, timedRecordWorld } from "./drain-receipt.test-utils.mjs";
import { evidenceDigest } from "./inventory-evidence.mjs";
import { previewDispatchKey, previewDispatchSchema } from "./preview-dispatch-record.mjs";
import { matchesPriorStarts, outcomeEvidence } from "./preview-outcome-evidence.mjs";
import { previewHistoryDigest } from "./preview-run-history.mjs";
import { previewRunTargetKey } from "./preview-run-jobs.mjs";
import { previewRunStartKey, previewRunStartSchema } from "./preview-run-start-record.mjs";
import { ownerId, repository, repositoryId } from "./target.mjs";

const sha = (char) => char.repeat(40);
const digest = (char) => char.repeat(64);
const headSha = sha("a");
const controllerSha = sha("d");
const prNumber = "51";
const environmentId = previewEnvironmentId({ repositoryId, prNumber });
const deploymentId = "dpl_synthetic51";
const generation = digest("e");
const publicationDigest = digest("7");
const workflowId = "321";
const e2eWorkflowId = "987";

const tokens = Object.freeze({
  approvalAccessToken: "synthetic-approval-token",
  sandboxAccessToken: "synthetic-sandbox-token",
  changeAccessToken: "synthetic-change-token",
  progressAccessToken: "synthetic-progress-token",
  dispatchJournalToken: "synthetic-dispatch-journal-token",
  GH_TOKEN: "synthetic-github-token",
  NEON_API_KEY: "synthetic-neon-token",
  VERCEL_CLIENT_SECRET: "synthetic-vercel-secret",
});

const target = Object.freeze({
  pr_number: prNumber,
  environment_id: environmentId,
  head_sha: headSha,
  deployment_id: deploymentId,
  generation,
});

const targetKey = previewRunTargetKey(target);

const desired = desiredPreviewEnvironment({
  repository_id: repositoryId,
  pr_number: prNumber,
  head_sha: headSha,
  head_ref: "feat/pr-51",
});

const ownApproval = Object.freeze({
  repository_id: String(repositoryId),
  pr_number: prNumber,
  head_sha: headSha,
  head_ref: "feat/pr-51",
  vercel_deployment_id: deploymentId,
  neon_project_id: "stub-project",
  neon_branch_id: "br-stub-51",
});

const siblingApproval = Object.freeze({
  ...ownApproval,
  pr_number: "222",
  head_ref: "feat/sibling",
  head_sha: sha("b"),
  vercel_deployment_id: "dpl_sibling222",
  neon_branch_id: "br-stub-222",
});

function createFixture() {
  const journal = timedRecordWorld();
  const ledger = approvalStorage({ bucket: previewEnvironmentState.bucket, key: approvalRecordKey });
  const putLedger = (rows, gen) => {
    const bytes = approvalRecordBytes(rows);
    assert.ok(bytes);
    return ledger.put(bytes, gen);
  };
  const initialApproval = putLedger([ownApproval], "1001");
  const controllers = new Map();
  const approvalsByRun = new Map();
  let journalReads = 0;

  const addController = (runId, { status = "completed", conclusion = "success", approved = true } = {}) => {
    const id = Number(runId);
    controllers.set(runId, {
      id,
      workflow_id: Number(workflowId),
      run_attempt: 1,
      event: "workflow_dispatch",
      path: ".github/workflows/workspace-preview-request.yml",
      head_branch: "main",
      head_sha: controllerSha,
      status,
      conclusion,
      repository: { id: repositoryId, owner: { id: ownerId } },
      head_repository: { id: repositoryId, owner: { id: ownerId } },
    });
    approvalsByRun.set(
      runId,
      approved
        ? [
            {
              state: "approved",
              user: { id: 777, login: "reviewer", type: "User" },
              environments: [{ id: 55, name: "workspace-backend-preview" }],
              comment: "ok",
            },
          ]
        : []
    );
  };

  const recordRun = ({
    runId,
    controllerRunId,
    flows = "admin",
    requestedFlows = flows,
    priorIds = [],
    approvalGeneration = initialApproval.generation,
    intentObservedAt = "2026-12-15T15:01:00.100Z",
    startObservedAt = "2026-12-15T15:01:05.500Z",
    runCreatedAt = "2026-12-15T15:01:02Z",
    intentOverrides = {},
    startOverrides = {},
  }) => {
    const historyDigest = previewHistoryDigest(targetKey, priorIds);
    const intent = {
      schema: previewDispatchSchema,
      repository_id: String(repositoryId),
      pr_number: prNumber,
      environment_id: environmentId,
      head_ref: "feat/pr-51",
      head_sha: headSha,
      deployment_id: deploymentId,
      generation,
      approval_generation: approvalGeneration,
      workflow_id: workflowId,
      controller_sha: controllerSha,
      run_id: controllerRunId,
      run_attempt: "1",
      e2e_workflow_id: e2eWorkflowId,
      requested_flows: requestedFlows,
      flows,
      history_digest: historyDigest,
      publication_digest: publicationDigest,
      observed_at: intentObservedAt,
      ...intentOverrides,
    };
    const intentKey = previewDispatchKey(environmentId, headSha, generation, historyDigest);
    const intentGen = journal.write(intentKey, new TextEncoder().encode(JSON.stringify(intent)));
    const start = {
      schema: previewRunStartSchema,
      repository_id: String(repositoryId),
      pr_number: prNumber,
      environment_id: environmentId,
      head_sha: headSha,
      deployment_id: deploymentId,
      generation,
      e2e_run_id: runId,
      history_digest: historyDigest,
      intent_generation: intentGen,
      intent_digest: evidenceDigest(intent),
      observed_at: startObservedAt,
      ...startOverrides,
    };
    const startKey = previewRunStartKey(environmentId, headSha, generation, runId);
    const startGen = journal.write(startKey, new TextEncoder().encode(JSON.stringify(start)));
    return { intentKey, intentGen, intent, startKey, startGen, start, runCreatedAt };
  };

  const creationByKey = new Map();
  const baseJournalRequest = journal.request;
  const request = async (input, init = {}) => {
    const url = new URL(input);
    const auth = init.headers?.Authorization;
    if (url.hostname === "storage.googleapis.com") {
      if (auth === `Bearer ${tokens.dispatchJournalToken}`) {
        journalReads++;
        const key = decodeURIComponent(url.pathname.split("/o/")[1] ?? "");
        if (
          init.method === "GET" &&
          key &&
          url.searchParams.get("alt") !== "media" &&
          creationByKey.has(key)
        ) {
          const stored = journal.at(key);
          if (stored.live) {
            return Response.json({
              bucket: previewEnvironmentState.bucket,
              name: key,
              generation: stored.live.generation,
              timeCreated: creationByKey.get(key),
            });
          }
        }
        return baseJournalRequest(input, {
          ...init,
          headers: { ...init.headers, Authorization: `Bearer ${worldToken}` },
        });
      }
      if (auth === `Bearer ${tokens.approvalAccessToken}`) {
        if (url.pathname === `/storage/v1/b/${previewEnvironmentState.bucket}`) {
          return Response.json({
            name: previewEnvironmentState.bucket,
            projectNumber: previewSandboxProjectNumber,
          });
        }
        if (url.pathname.endsWith(`/o/${encodeURIComponent(approvalRecordKey)}`)) {
          return ledger.object(url);
        }
        if (url.searchParams.get("prefix") === approvalRecordKey) {
          return ledger.listing(url);
        }
      }
    }
    if (url.hostname === "api.github.com" && auth === `Bearer ${tokens.GH_TOKEN}`) {
      const prefix = `/repos/${repository}/`;
      const path = url.pathname.slice(prefix.length);
      if (path === "environments/workspace-backend-preview") {
        return Response.json({
          id: 55,
          name: "workspace-backend-preview",
          protection_rules: [
            {
              type: "required_reviewers",
              prevent_self_review: true,
              reviewers: [{ type: "User", reviewer: { id: 777 } }],
            },
          ],
        });
      }
      const approvalMatch = /^actions\/runs\/(\d+)\/approvals$/.exec(path);
      if (approvalMatch && approvalsByRun.has(approvalMatch[1])) {
        return Response.json(approvalsByRun.get(approvalMatch[1]));
      }
      const runMatch = /^actions\/runs\/(\d+)(?:\/attempts\/1)?$/.exec(path);
      if (runMatch && controllers.has(runMatch[1])) {
        return Response.json(controllers.get(runMatch[1]));
      }
    }
    return new Response(null, { status: 404 });
  };

  const makeReader = (contextOverrides = {}, readerOverrides = {}) => ({
    target,
    workflowId: e2eWorkflowId,
    proof: {
      context: {
        workflowId,
        request,
        approvalAccessToken: tokens.approvalAccessToken,
        sandboxAccessToken: tokens.sandboxAccessToken,
        changeAccessToken: tokens.changeAccessToken,
        progressAccessToken: tokens.progressAccessToken,
        credentials: {
          GH_TOKEN: tokens.GH_TOKEN,
          NEON_API_KEY: tokens.NEON_API_KEY,
          VERCEL_CLIENT_SECRET: tokens.VERCEL_CLIENT_SECRET,
        },
        ...contextOverrides,
      },
      demand: { scope: { desired } },
      publication: { target: { expected: { approval: ownApproval } } },
    },
    ...readerOverrides,
  });

  const makePermission = (overrides = {}) => ({
    repository_id: String(repositoryId),
    pr_number: prNumber,
    environment_id: environmentId,
    head_ref: "feat/pr-51",
    head_sha: headSha,
    deployment_id: deploymentId,
    generation,
    approval_generation: ledger.versions.at(-1).generation,
    workflow_id: workflowId,
    controller_sha: controllerSha,
    run_id: "9999",
    run_attempt: "1",
    e2e_workflow_id: e2eWorkflowId,
    requested_flows: "admin",
    flows: "admin",
    history_digest: previewHistoryDigest(targetKey, []),
    publication_digest: publicationDigest,
    ...overrides,
  });

  const registerConfirmedRun = (options) => {
    const rec = recordRun(options);
    creationByKey.set(rec.intentKey, options.intentCreatedAt ?? "2026-12-15T15:01:00.200Z");
    creationByKey.set(rec.startKey, options.startCreatedAt ?? "2026-12-15T15:01:05.600Z");
    return rec;
  };

  return {
    journal,
    ledger,
    putLedger,
    addController,
    registerConfirmedRun,
    makeReader,
    makePermission,
    get journalReads() {
      return journalReads;
    },
  };
}

describe("matchesPriorStarts", () => {
  test("verifies strict start ordering including superseded runs and unrelated edits", () => {
    const historyDigest = previewHistoryDigest(targetKey, ["98", "100"]);
    const proof = {
      requested: {
        createdAt: "2026-12-15T15:05:00.123Z",
        entry: { history_digest: historyDigest },
      },
      started: {
        entry: { observed_at: "2026-12-15T15:05:06.456Z" },
      },
    };
    const started = new Map([
      ["98", "2026-12-15T15:01:00Z"],
      ["100", "2026-12-15T15:03:00Z"],
      ["101", "2026-12-15T15:05:02Z"],
      ["102", "2026-12-15T15:09:00Z"],
    ]);
    assert.equal(matchesPriorStarts(target, started, "101", proof), true);

    // Timestamp tie cannot establish which history the controller saw.
    const tied = new Map(started);
    tied.set("102", "2026-12-15T15:05:02Z");
    assert.equal(matchesPriorStarts(target, tied, "101", proof), false);

    // Extra earlier run invalidates the prior history digest.
    const extraPrior = new Map(started);
    extraPrior.set("99", "2026-12-15T15:02:00Z");
    assert.equal(matchesPriorStarts(target, extraPrior, "101", proof), false);

    // Run started before intent or after confirmation fails.
    const tooEarly = new Map(started);
    tooEarly.set("101", "2026-12-15T15:04:59Z");
    assert.equal(matchesPriorStarts(target, tooEarly, "101", proof), false);
    const tooLate = new Map(started);
    tooLate.set("101", "2026-12-15T15:05:07Z");
    assert.equal(matchesPriorStarts(target, tooLate, "101", proof), false);

    // Malformed inputs fail closed without throwing.
    assert.equal(matchesPriorStarts(null, started, "101", proof), false);
    assert.equal(matchesPriorStarts(target, {}, "101", proof), false);
    assert.equal(matchesPriorStarts(target, started, "bad", proof), false);
    assert.equal(matchesPriorStarts(target, started, "101", null), false);
  });
});

describe("outcomeEvidence", () => {
  test("verifies confirmed passed and failed runs across sibling-only approval moves", async () => {
    const f = createFixture();
    f.addController("500");
    f.addController("501");
    f.registerConfirmedRun({
      runId: "100",
      controllerRunId: "500",
      flows: "admin",
      priorIds: [],
      intentCreatedAt: "2026-12-15T15:01:00.200Z",
      startObservedAt: "2026-12-15T15:01:05.500Z",
    });
    const afterSibling = f.putLedger([ownApproval, siblingApproval]);
    f.registerConfirmedRun({
      runId: "101",
      controllerRunId: "501",
      flows: "payments",
      requestedFlows: "payments,admin",
      priorIds: ["98", "100"],
      approvalGeneration: afterSibling.generation,
      intentObservedAt: "2026-12-15T15:05:00.100Z",
      intentCreatedAt: "2026-12-15T15:05:00.200Z",
      startObservedAt: "2026-12-15T15:05:05.500Z",
      startCreatedAt: "2026-12-15T15:05:05.600Z",
    });
    const history = {
      runs: [
        { target, run_id: "101", run_attempt: "1", flows: "payments", state: "failed" },
        { target, run_id: "100", run_attempt: "1", flows: "admin", state: "passed" },
        { target, run_id: "98", run_attempt: "1", flows: "admin", state: "superseded" },
      ],
      started: new Map([
        ["98", "2026-12-15T15:00:30Z"],
        ["100", "2026-12-15T15:01:02Z"],
        ["101", "2026-12-15T15:05:02Z"],
      ]),
    };
    // Run 100 was dispatched before run 98? No, 98 was at 15:00:30Z so run 100 must fail if 98 wasn't in its priorIds!
    assert.equal(
      await outcomeEvidence(f.makeReader(), history, f.makePermission(), tokens.dispatchJournalToken),
      undefined
    );

    // Move superseded run 98 after run 100 and before run 101 so both prior-start digests match.
    history.started.set("98", "2026-12-15T15:03:00Z");
    const first = await outcomeEvidence(
      f.makeReader(),
      history,
      f.makePermission(),
      tokens.dispatchJournalToken
    );
    assert.match(first, /^[0-9a-f]{64}$/);

    // Another sibling-only ledger update keeps the exact evidence valid.
    f.putLedger([ownApproval]);
    const second = await outcomeEvidence(
      f.makeReader(),
      history,
      f.makePermission(),
      tokens.dispatchJournalToken
    );
    assert.equal(second, first);
  });

  test("rejects removed, replaced and unreadable approval history", async () => {
    for (const interruption of ["removed", "replaced", "unreadable"]) {
      const f = createFixture();
      f.addController("500");
      f.registerConfirmedRun({ runId: "100", controllerRunId: "500" });
      if (interruption === "removed") f.putLedger([siblingApproval]);
      if (interruption === "replaced") {
        f.putLedger([{ ...ownApproval, vercel_deployment_id: "dpl_other" }]);
      }
      f.putLedger([ownApproval, siblingApproval]);
      if (interruption === "unreadable") f.ledger.versions[0].state = "soft-deleted";

      const history = {
        runs: [{ target, run_id: "100", run_attempt: "1", flows: "admin", state: "passed" }],
        started: new Map([["100", "2026-12-15T15:01:02Z"]]),
      };
      assert.equal(
        await outcomeEvidence(f.makeReader(), history, f.makePermission(), tokens.dispatchJournalToken),
        undefined,
        interruption
      );
    }
  });

  test("rejects missing readers, duplicate tokens, same controller run and malformed proofs with no journal reads", async () => {
    const f = createFixture();
    f.addController("500");
    f.registerConfirmedRun({ runId: "100", controllerRunId: "500" });
    const history = {
      runs: [{ target, run_id: "100", run_attempt: "1", flows: "admin", state: "passed" }],
      started: new Map([["100", "2026-12-15T15:01:02Z"]]),
    };

    for (const badToken of [
      undefined,
      "",
      tokens.approvalAccessToken,
      tokens.sandboxAccessToken,
      tokens.changeAccessToken,
      tokens.progressAccessToken,
      tokens.GH_TOKEN,
      tokens.NEON_API_KEY,
      tokens.VERCEL_CLIENT_SECRET,
    ]) {
      assert.equal(await outcomeEvidence(f.makeReader(), history, f.makePermission(), badToken), undefined);
    }
    assert.equal(
      await outcomeEvidence(
        f.makeReader({ workflowId: e2eWorkflowId }),
        history,
        f.makePermission(),
        tokens.dispatchJournalToken
      ),
      undefined
    );
    assert.equal(
      await outcomeEvidence(
        f.makeReader(),
        history,
        f.makePermission({ controller_sha: headSha }),
        tokens.dispatchJournalToken
      ),
      undefined
    );
    assert.equal(f.journalReads, 0);

    // Same controller run ID cannot credit its own dispatched E2E run.
    assert.equal(
      await outcomeEvidence(
        f.makeReader(),
        history,
        f.makePermission({ run_id: "500" }),
        tokens.dispatchJournalToken
      ),
      undefined
    );

    // Unapproved or failed dispatching controller gets no credit.
    f.addController("500", { approved: false });
    assert.equal(
      await outcomeEvidence(f.makeReader(), history, f.makePermission(), tokens.dispatchJournalToken),
      undefined
    );
    f.addController("500", { status: "completed", conclusion: "cancelled", approved: true });
    assert.equal(
      await outcomeEvidence(f.makeReader(), history, f.makePermission(), tokens.dispatchJournalToken),
      undefined
    );

    // Duplicate run IDs and unexpected states fail closed.
    f.addController("500");
    assert.equal(
      await outcomeEvidence(
        f.makeReader(),
        {
          runs: [
            { target, run_id: "100", run_attempt: "1", flows: "admin", state: "passed" },
            { target, run_id: "100", run_attempt: "1", flows: "admin", state: "passed" },
          ],
          started: history.started,
        },
        f.makePermission(),
        tokens.dispatchJournalToken
      ),
      undefined
    );
    assert.equal(
      await outcomeEvidence(
        f.makeReader(),
        {
          runs: [{ target, run_id: "100", run_attempt: "1", flows: "admin", state: "bogus" }],
          started: history.started,
        },
        f.makePermission(),
        tokens.dispatchJournalToken
      ),
      undefined
    );
  });

  test("preserves skipped-none for status publication while still rejecting running and failed runs", async () => {
    const f = createFixture();
    const skip = f.makePermission({ kind: "skipped-none", flows: "none" });
    const passedHistory = {
      runs: [{ target, run_id: "100", run_attempt: "1", flows: "admin", state: "passed" }],
      started: new Map([["100", "2026-12-15T15:01:02Z"]]),
    };
    const digestValue = await outcomeEvidence(
      f.makeReader(),
      passedHistory,
      skip,
      tokens.dispatchJournalToken
    );
    assert.match(digestValue, /^[0-9a-f]{64}$/);
    assert.equal(f.journalReads, 0);

    for (const state of ["failed", "running"]) {
      assert.equal(
        await outcomeEvidence(
          f.makeReader(),
          {
            runs: [{ target, run_id: "100", run_attempt: "1", flows: "admin", state }],
            started: passedHistory.started,
          },
          skip,
          tokens.dispatchJournalToken
        ),
        undefined,
        state
      );
    }
  });
});
