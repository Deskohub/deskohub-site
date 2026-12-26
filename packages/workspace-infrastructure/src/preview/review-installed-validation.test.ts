import { expect, test } from "bun:test";
import * as Redacted from "effect/Redacted";

const { attachStatusPublisher } = await import(
  new URL("./publish-preview-e2e-status.test-utils.mjs", import.meta.url).href
);
const { publishPreviewE2EStatus } = await import(
  new URL("./plan-preview-e2e.mjs", import.meta.url).href
);
const { reviewInstalledPreviewJob } = await import(
  new URL("./review-installed-preview.mjs", import.meta.url).href
);
const { reviewPreviewJob } = await import(
  new URL("./review-preview-job.mjs", import.meta.url).href
);
const { reviewInstalledValidation } = await import(
  new URL("./review-installed-validation.mjs", import.meta.url).href
);
const {
  expectCleanResult,
  expectRefusedResult,
  expectZeroValidationIo,
  inspectValidation,
  validationHarness,
  validationHost,
} = await import(
  new URL("./review-installed-validation.test-utils.mjs", import.meta.url).href
);
const {
  firstCoverage,
  firstPreviewPair,
  firstPublicationWorld,
  publishFirstPreview,
  publishPreviewPair,
} = await import(
  new URL("./first-preview-publication.test-utils.mjs", import.meta.url).href
);
const { migrateRequestedPreview } = await import(
  new URL("./migrate-requested-preview.mjs", import.meta.url).href
);
const { migrationRequest } = await import(
  new URL("./migrate-requested-preview.test-utils.mjs", import.meta.url).href
);
const { connectionsFor } = await import(
  new URL("./verify-preview-migration.test-utils.mjs", import.meta.url).href
);
const { completeConfirmedRun, dispatchFixture, updateApprovalLedger } =
  await import(
    new URL("./dispatch-preview-e2e.test-utils.mjs", import.meta.url).href
  );
const { isPreviewMetadataRead } = await import(
  new URL("./preview-review.test-utils.mjs", import.meta.url).href
);

const timeout = 240_000;
const writerRoles = new Set([
  "state",
  "container",
  "grant",
  "version",
  "journal",
]);

type RecordCall = { role: string; method: string; host: string; path: string };

const assertViewerOnlyRecordReads = (
  record: { calls: RecordCall[]; rejected: RecordCall[] },
  startIndex: number
) => {
  const later = record.calls.slice(startIndex);
  expect(later.some((call) => call.role === "viewer")).toBe(true);
  expect(later.every(isPreviewMetadataRead)).toBe(true);
  expect(later.some((call) => writerRoles.has(call.role))).toBe(false);
  expect(record.rejected).toBeEmpty();
};

test(
  "observes the original installed lifecycle across migration target, confirmation, and coverage without writes",
  async () => {
    const world = firstPublicationWorld(1, { installed: true });
    const published = await publishFirstPreview(world);
    const coverage = await firstCoverage(world);
    const record = world.publication.provisioned.record;
    const recordStart = record.calls.length;
    const sandboxWritesBefore = world.sandbox.writes.length;

    const migrated = migrationRequest(
      coverage.sample.options,
      world.desired,
      world.journal
    );
    const connections = connectionsFor(1);

    // 1. migration-target verifies the installed preview and strips deployment_id.
    const targetHarness = validationHarness(migrated.options, {
      connections,
      migrationSource: migrated.options.migration,
    });
    const verified = await inspectValidation(targetHarness.migrationTarget());
    expect(verified).toEqual({
      state: "verified",
      pr_number: 1,
      head_sha: world.desired.version.head_sha,
      generation: published.observed.generation,
      flows: "admin",
      run_e2e: true,
    });
    expectCleanResult(verified, [
      "flows",
      "generation",
      "head_sha",
      "pr_number",
      "run_e2e",
      "state",
    ]);
    expect(targetHarness.calls.probes).toBe(1);
    expect(targetHarness.transport.writes).toBeEmpty();

    // Wrong writer pair refuses before probing the frontend.
    targetHarness.resetCalls();
    const wrongWriter = await inspectValidation(
      targetHarness.migrationTarget(connectionsFor(2))
    );
    expectRefusedResult(wrongWriter, "migration-unverified");
    expect(targetHarness.calls.probes).toBe(0);

    // 2. migration-confirmation refuses before migration and triggers no writes.
    targetHarness.resetCalls();
    const beforeMigration = await inspectValidation(
      targetHarness.migrationConfirmation()
    );
    expectRefusedResult(beforeMigration, "migration-unverified");
    expect(migrated.applied).toBeEmpty();
    expect(migrated.uploads).toBeEmpty();
    expect(migrated.decisions).toBeEmpty();
    expect(targetHarness.transport.writes).toBeEmpty();

    // 3. Initial coverage before first dispatch needs no DB URLs or migration evidence.
    const initialCoverageHarness = validationHarness(coverage.input, {
      dispatchJournalToken: coverage.input.dispatchJournalToken,
      e2eWorkflowId: coverage.input.e2eWorkflowId,
    });
    const initialPlan = await inspectValidation(
      initialCoverageHarness.coverage({ includeMigration: false })
    );
    expect(initialPlan).toEqual({ state: "missing", flows: "admin" });
    expectCleanResult(initialPlan, ["flows", "state"]);
    expect(initialCoverageHarness.transport.writes).toBeEmpty();

    // 4. Execute migration via the real existing controller, then confirm read-only.
    expect((await migrateRequestedPreview(migrated.options)).state).toBe(
      "migrated"
    );
    expect(migrated.applied).toHaveLength(1);
    const uploadsAfterMigration = migrated.uploads.length;

    targetHarness.resetCalls();
    const {
      job: confirmInput,
      drivers,
      calls,
    } = validationHost(targetHarness.migrationConfirmation());
    const pendingConfirm = reviewInstalledPreviewJob(confirmInput, drivers);
    // Mutating caller input synchronously after invocation cannot alter the snapshot.
    confirmInput.env.PR_NUMBER = "99";
    confirmInput.env.WORKSPACE_PREVIEW_MODE = "off";
    confirmInput.credentials.GH_TOKEN = "mutated-after-call";
    confirmInput.bindingJournalToken = "mutated-binding";
    confirmInput.migration.accessToken = "mutated-migration-token";
    confirmInput.migration.plan.after_digest = "f".repeat(64);
    drivers.readSchema = () => {
      throw new Error("reader replaced after the review started");
    };
    const confirmed = await pendingConfirm;
    expect(calls.sessions).toBeGreaterThan(0);
    expect(calls.closed).toBe(calls.sessions);
    expect(confirmed).toEqual({
      state: "confirmed",
      pr_number: 1,
      head_sha: world.desired.version.head_sha,
      generation: published.observed.generation,
    });
    expectCleanResult(confirmed, [
      "generation",
      "head_sha",
      "pr_number",
      "state",
    ]);
    expect(targetHarness.calls.probes).toBe(1);
    expect(targetHarness.calls.schemaReads).toBeGreaterThan(0);
    expect(migrated.applied).toHaveLength(1);
    expect(migrated.uploads).toHaveLength(uploadsAfterMigration);
    expect(targetHarness.transport.writes).toBeEmpty();

    // 5. After the first confirmed run, coverage requires read-only migration
    // evidence and plans only missing flows when the selection grows.
    const dispatch = await dispatchFixture(
      { ...coverage, migrated },
      world.journal
    );
    await completeConfirmedRun(dispatch);
    const dispatchPostsAfterFirst = dispatch.posts.length;
    const coverageHarness = validationHarness(dispatch.options, {
      migrationSource: dispatch.options.migration,
      dispatchJournalToken: dispatch.options.dispatchJournalToken,
      e2eWorkflowId: dispatch.options.e2eWorkflowId,
    });

    // Without migration evidence, a completed run cannot be credited.
    const withoutMigration = await inspectValidation(
      coverageHarness.coverage({ includeMigration: false })
    );
    expectRefusedResult(withoutMigration, "coverage-unverified");

    // With read-only migration evidence, admin is covered.
    const covered = await inspectValidation(
      coverageHarness.coverage({ includeMigration: true })
    );
    expect(covered).toEqual({ state: "covered" });
    expectCleanResult(covered, ["state"]);

    // Adding payments asks only for the missing flow, not admin again.
    world.pr.body = "## E2E flows\n- admin\n- payments\n";
    const missingOnly = await inspectValidation(
      coverageHarness.coverage({ includeMigration: true })
    );
    expect(missingOnly).toEqual({ state: "missing", flows: "payments" });
    expectCleanResult(missingOnly, ["flows", "state"]);

    // A confirmed failure on payments asks for rerun of payments.
    const { nextController } = await completeConfirmedRun(dispatch, {
      state: "failed",
    });
    const dispatchPostsAfterSecond = dispatch.posts.length;
    const rerun = await inspectValidation(
      coverageHarness.coverage({ includeMigration: true })
    );
    expect(rerun).toEqual({ state: "rerun-required", flows: "payments" });
    expectCleanResult(rerun, ["flows", "state"]);

    // A verdict for the added flow needs its own review. The previous
    // successful admin run remains credited across the selection change.
    const { writer, status } = attachStatusPublisher(dispatch, nextController);
    const audit = validationHarness(writer, {
      migrationSource: writer.migration,
    });
    const input = audit.coverage({
      includeMigration: true,
      overrides: {
        review: "status",
        statusJournalToken: writer.statusJournalToken,
      },
    });
    const verdict = validationHost(input);
    expectRefusedResult(await reviewPreviewJob(verdict.job, verdict.drivers));
    for (const settings of [
      { ...verdict.job, migration: undefined },
      { ...verdict.job, statusJournalToken: verdict.job.dispatchJournalToken },
      { ...verdict.job, statusToken: writer.statusToken },
      { ...verdict.job, review: "coverage" },
    ]) {
      expectRefusedResult(
        await reviewInstalledPreviewJob(settings, verdict.drivers)
      );
    }
    expectRefusedResult(
      await reviewInstalledPreviewJob(verdict.job, {
        ...verdict.drivers,
        authorizeStatus: writer.authorizeStatus,
      })
    );
    expect(verdict.calls).toEqual({
      sessions: 0,
      closed: 0,
      pull: 0,
      requests: 0,
    });
    expectZeroValidationIo(audit.calls);
    const outcome = { kind: "failed", flows: "payments" };
    expect(
      await reviewInstalledPreviewJob(verdict.job, verdict.drivers)
    ).toEqual({
      state: "review-status",
      ...outcome,
    });
    expect(status.posts).toBeEmpty();
    expect(status.decisions).toBeEmpty();
    expect(status.intents()).toBeEmpty();

    // Only the separate publisher can record the result.
    expect(await publishPreviewE2EStatus(writer)).toEqual({
      state: "published",
      ...outcome,
    });
    const decisions = status.decisions.length;
    expect(await inspectValidation(input)).toEqual({
      state: "status-confirmed",
      ...outcome,
    });
    expect(status.posts).toHaveLength(1);
    expect(status.intents()).toHaveLength(1);
    expect(status.receipts()).toHaveLength(1);
    expect(status.decisions).toHaveLength(decisions);
    expect(verdict.calls.closed).toBe(verdict.calls.sessions);
    expect(audit.transport.writes).toBeEmpty();

    // An active run pauses coverage with wait.
    dispatch.history.make({ state: "running", flows: "payments" });
    const waiting = await reviewInstalledValidation(
      coverageHarness.coverage({ includeMigration: true })
    );
    expect(waiting).toEqual({ state: "wait" });
    expectCleanResult(waiting, ["state"]);

    expect(dispatch.posts).toHaveLength(dispatchPostsAfterSecond);
    expect(dispatchPostsAfterFirst).toBe(1);
    expect(coverageHarness.transport.writes).toBeEmpty();
    expect(world.sandbox.writes).toHaveLength(sandboxWritesBefore);
    assertViewerOnlyRecordReads(record, recordStart);
  },
  timeout
);

test(
  "distinguishes label-only preview from no-demand skip and refuses standalone previews",
  async () => {
    const world = firstPublicationWorld(1, {
      installed: true,
      flows: "none",
    });
    const published = await publishFirstPreview(world);
    const coverage = await firstCoverage(world);
    const migrated = migrationRequest(
      coverage.sample.options,
      world.desired,
      world.journal
    );
    expect((await migrateRequestedPreview(migrated.options)).state).toBe(
      "migrated"
    );

    const record = world.publication.provisioned.record;
    const recordStart = record.calls.length;
    const sandboxWritesBefore = world.sandbox.writes.length;
    const connections = connectionsFor(1);

    const migrationHarness = validationHarness(migrated.options, {
      connections,
      migrationSource: migrated.options.migration,
    });
    const coverageHarness = validationHarness(coverage.input, {
      dispatchJournalToken: coverage.input.dispatchJournalToken,
      e2eWorkflowId: coverage.input.e2eWorkflowId,
    });

    // Label-only (`flows: none` + `workspace-preview` label):
    // migration-target & migration-confirmation run, coverage is preview-only
    // without touching commit ownership or workflow history.
    const verified = await reviewInstalledValidation(
      migrationHarness.migrationTarget()
    );
    expect(verified).toEqual({
      state: "verified",
      pr_number: 1,
      head_sha: world.desired.version.head_sha,
      generation: published.observed.generation,
      flows: "none",
      run_e2e: false,
    });
    expectCleanResult(verified, [
      "flows",
      "generation",
      "head_sha",
      "pr_number",
      "run_e2e",
      "state",
    ]);

    const confirmed = await reviewInstalledValidation(
      migrationHarness.migrationConfirmation()
    );
    expect(confirmed).toEqual({
      state: "confirmed",
      pr_number: 1,
      head_sha: world.desired.version.head_sha,
      generation: published.observed.generation,
    });
    expectCleanResult(confirmed, [
      "generation",
      "head_sha",
      "pr_number",
      "state",
    ]);

    const previewOnly = await reviewInstalledValidation(
      coverageHarness.coverage()
    );
    expect(previewOnly).toEqual({ state: "preview-only" });
    expectCleanResult(previewOnly, ["state"]);
    expect(coverageHarness.calls.probes).toBe(1);
    expect(coverage.commits).toBeEmpty();
    expect(coverage.history.calls).toBeEmpty();

    // Removing the label turns all three choices into no-demand skips before
    // any coordinator, provider, frontend, or schema read.
    world.pr.labels = [];
    migrationHarness.resetCalls();
    coverageHarness.resetCalls();

    for (const input of [
      migrationHarness.migrationTarget(),
      migrationHarness.migrationConfirmation(),
    ]) {
      const skipped = await reviewInstalledValidation(input);
      expect(skipped).toEqual({ state: "skipped", reason: "no-demand" });
      expectCleanResult(skipped, ["reason", "state"]);
    }
    expect(migrationHarness.calls.pull).toBeGreaterThan(0);
    expect(migrationHarness.calls.sessions).toBe(0);
    expect(migrationHarness.calls.requests).toBe(0);
    expect(migrationHarness.calls.probes).toBe(0);
    expect(migrationHarness.calls.schemaReads).toBe(0);

    const skippedCoverage = await reviewInstalledValidation(
      coverageHarness.coverage()
    );
    expect(skippedCoverage).toEqual({ state: "skipped", reason: "no-demand" });
    expectCleanResult(skippedCoverage, ["reason", "state"]);
    expect(coverageHarness.calls.pull).toBeGreaterThan(0);
    expect(coverageHarness.calls.sessions).toBe(0);
    expect(coverageHarness.calls.requests).toBe(0);
    expect(coverageHarness.calls.probes).toBe(0);

    expect(migrationHarness.transport.writes).toBeEmpty();
    expect(coverageHarness.transport.writes).toBeEmpty();
    expect(world.sandbox.writes).toHaveLength(sandboxWritesBefore);
    assertViewerOnlyRecordReads(record, recordStart);

    // Standalone (non-installed) previews are refused across all three choices.
    const standalone = firstPublicationWorld(2, { installed: false });
    await publishFirstPreview(standalone);
    const standaloneCoverage = await firstCoverage(standalone);
    const standaloneMigrated = migrationRequest(
      standaloneCoverage.sample.options,
      standalone.desired,
      standalone.journal
    );
    const standaloneHarness = validationHarness(standaloneMigrated.options, {
      connections: connectionsFor(2),
      migrationSource: standaloneMigrated.options.migration,
      bindingJournalToken: "synthetic-standalone-binding-token",
    });
    const standaloneCoverageHarness = validationHarness(
      standaloneCoverage.input,
      {
        bindingJournalToken: "synthetic-standalone-binding-token",
        dispatchJournalToken: standaloneCoverage.input.dispatchJournalToken,
        e2eWorkflowId: standaloneCoverage.input.e2eWorkflowId,
      }
    );
    expectRefusedResult(
      await reviewInstalledValidation(standaloneHarness.migrationTarget()),
      "migration-unverified"
    );
    expectRefusedResult(
      await reviewInstalledValidation(
        standaloneHarness.migrationConfirmation()
      ),
      "migration-unverified"
    );
    expectRefusedResult(
      await reviewInstalledValidation(standaloneCoverageHarness.coverage()),
      "coverage-unverified"
    );
  },
  timeout
);

test(
  "isolates same-commit siblings and refuses stale state, publication, ledger, and journal uncertainty",
  async () => {
    // Same-commit sibling PRs stay distinct, reject foreign binding tokens, and
    // report shared-head for coverage without querying workflow history.
    const pair = firstPreviewPair({ installed: true });
    const { original, sibling } = await publishPreviewPair(pair);
    const [left, right] = await Promise.all([
      firstCoverage(original),
      firstCoverage(sibling),
    ]);
    const pairWritesBefore = original.sandbox.writes.length;

    const leftHarness = validationHarness(left.sample.options, {
      connections: connectionsFor(1),
    });
    const rightHarness = validationHarness(right.sample.options, {
      connections: connectionsFor(2),
    });
    const [leftVerified, rightVerified] = await Promise.all([
      reviewInstalledValidation(leftHarness.migrationTarget()),
      reviewInstalledValidation(rightHarness.migrationTarget()),
    ]);
    expect(leftVerified.state).toBe("verified");
    expect(rightVerified.state).toBe("verified");
    expect(leftVerified.generation).not.toBe(rightVerified.generation);

    expectRefusedResult(
      await reviewInstalledValidation(
        leftHarness.migrationTarget({
          bindingJournalToken: right.sample.options.bindingJournalToken,
        })
      ),
      "migration-unverified"
    );

    const sharedCoverageHarness = validationHarness(left.input, {
      dispatchJournalToken: left.input.dispatchJournalToken,
      e2eWorkflowId: left.input.e2eWorkflowId,
    });
    const blocked = await reviewInstalledValidation(
      sharedCoverageHarness.coverage()
    );
    expect(blocked).toEqual({ state: "blocked", reason: "shared-head" });
    expectCleanResult(blocked, ["reason", "state"]);
    expect(left.history.calls).toBeEmpty();
    expect(original.sandbox.writes).toHaveLength(pairWritesBefore);

    // Uncertainty checks on a migrated installed preview with a confirmed run.
    const world = firstPublicationWorld(1, { installed: true });
    await publishFirstPreview(world);
    const coverage = await firstCoverage(world);
    const migrated = migrationRequest(
      coverage.sample.options,
      world.desired,
      world.journal
    );
    expect((await migrateRequestedPreview(migrated.options)).state).toBe(
      "migrated"
    );
    const writesBefore = world.sandbox.writes.length;

    // 1. Stale PR demand changing during frontend probe refuses migration-target and confirmation.
    const staleBody = world.pr.body;
    const staleHarness = validationHarness(migrated.options, {
      connections: connectionsFor(1),
      migrationSource: migrated.options.migration,
      onProbe: (response: Response) => {
        world.pr.body = "## E2E flows\n- admin\n- payments\n";
        return response;
      },
    });
    expectRefusedResult(
      await reviewInstalledValidation(staleHarness.migrationTarget()),
      "migration-unverified"
    );
    world.pr.body = staleBody;
    expectRefusedResult(
      await reviewInstalledValidation(staleHarness.migrationConfirmation()),
      "migration-unverified"
    );
    world.pr.body = staleBody;

    // 2. Publication uncertainty: frontend probe throws internal error (must not leak)
    // and live binding secret access policy drifts.
    const throwingProbeHarness = validationHarness(migrated.options, {
      connections: connectionsFor(1),
      migrationSource: migrated.options.migration,
      onProbe: () => {
        throw new Error(
          "private-cause https://secret.vercel.app postgresql://neondb_owner:pw@ep"
        );
      },
    });
    expectRefusedResult(
      await reviewInstalledValidation(throwingProbeHarness.migrationTarget()),
      "migration-unverified"
    );
    expectRefusedResult(
      await reviewInstalledValidation(
        throwingProbeHarness.migrationConfirmation()
      ),
      "migration-unverified"
    );

    const record = world.publication.provisioned.record;
    const secret = world.sandbox.sandbox.secrets.get(record.identity.name);
    const pinnedEtag = secret.accessPolicy.etag;
    const steadyMigrationHarness = validationHarness(migrated.options, {
      connections: connectionsFor(1),
      migrationSource: migrated.options.migration,
    });
    secret.accessPolicy.etag = '"drifted"';
    expectRefusedResult(
      await reviewInstalledValidation(steadyMigrationHarness.migrationTarget()),
      "migration-unverified"
    );
    expectRefusedResult(
      await reviewInstalledValidation(
        steadyMigrationHarness.migrationConfirmation()
      ),
      "migration-unverified"
    );
    secret.accessPolicy.etag = pinnedEtag;

    // 3. Migration journal / schema & ledger uncertainty refuses migration-confirmation.
    migrated.writer.schema = "0".repeat(64);
    expectRefusedResult(
      await reviewInstalledValidation(
        steadyMigrationHarness.migrationConfirmation()
      ),
      "migration-unverified"
    );
    migrated.writer.schema = migrated.plan.after_digest;

    const brokenJournalHarness = validationHarness(migrated.options, {
      connections: connectionsFor(1),
      migrationSource: migrated.options.migration,
      onCall: (call: { host: string; path: string; prefix: string | null }) => {
        if (
          call.host === "storage.googleapis.com" &&
          (call.prefix?.startsWith("preview-migrations/") ||
            call.path.includes("preview-migrations%2F"))
        ) {
          return new Response(null, { status: 503 });
        }
        return undefined;
      },
    });
    expectRefusedResult(
      await reviewInstalledValidation(
        brokenJournalHarness.migrationConfirmation()
      ),
      "migration-unverified"
    );

    const brokenLedgerHarness = validationHarness(migrated.options, {
      connections: connectionsFor(1),
      migrationSource: migrated.options.migration,
      onCall: (call: { host: string; path: string; prefix: string | null }) => {
        if (
          call.host === "storage.googleapis.com" &&
          (call.prefix?.includes("preview-approvals") ||
            call.path.includes("preview-approvals"))
        ) {
          return new Response(null, { status: 503 });
        }
        return undefined;
      },
    });
    expectRefusedResult(
      await reviewInstalledValidation(brokenLedgerHarness.migrationTarget()),
      "migration-unverified"
    );
    expectRefusedResult(
      await reviewInstalledValidation(
        brokenLedgerHarness.migrationConfirmation()
      ),
      "migration-unverified"
    );

    // 4. Coverage uncertainty after confirmed run: unconfirmed run (journal gap),
    // unreadable dispatch journal, stale demand, publication drift, schema mismatch,
    // and interrupted approval ledger.
    const dispatch = await dispatchFixture(
      { ...coverage, migrated },
      world.journal
    );
    await completeConfirmedRun(dispatch);
    const dispatchPostsBefore = dispatch.posts.length;

    const coverageHarness = validationHarness(dispatch.options, {
      migrationSource: dispatch.options.migration,
      dispatchJournalToken: dispatch.options.dispatchJournalToken,
      e2eWorkflowId: dispatch.options.e2eWorkflowId,
    });
    expect(
      await reviewInstalledValidation(
        coverageHarness.coverage({ includeMigration: true })
      )
    ).toEqual({ state: "covered" });

    // Unconfirmed GitHub run without dispatch/start journal entry.
    dispatch.history.make();
    expectRefusedResult(
      await reviewInstalledValidation(
        coverageHarness.coverage({ includeMigration: true })
      ),
      "coverage-unverified"
    );
    dispatch.history.records.pop();

    // Unreadable dispatch journal.
    dispatch.dispatchHooks.journalRead = () =>
      new Response(null, { status: 503 });
    expectRefusedResult(
      await reviewInstalledValidation(
        coverageHarness.coverage({ includeMigration: true })
      ),
      "coverage-unverified"
    );
    dispatch.dispatchHooks.journalRead = undefined;

    // Publication drift during coverage.
    secret.accessPolicy.etag = '"drifted"';
    expectRefusedResult(
      await reviewInstalledValidation(
        coverageHarness.coverage({ includeMigration: true })
      ),
      "coverage-unverified"
    );
    secret.accessPolicy.etag = pinnedEtag;

    // Schema mismatch during coverage.
    migrated.writer.schema = "0".repeat(64);
    expectRefusedResult(
      await reviewInstalledValidation(
        coverageHarness.coverage({ includeMigration: true })
      ),
      "coverage-unverified"
    );
    migrated.writer.schema = migrated.plan.after_digest;

    // Stale demand during coverage probe.
    const staleCoverageHarness = validationHarness(dispatch.options, {
      migrationSource: dispatch.options.migration,
      dispatchJournalToken: dispatch.options.dispatchJournalToken,
      e2eWorkflowId: dispatch.options.e2eWorkflowId,
      onProbe: (response: Response) => {
        world.pr.body = "## E2E flows\n- admin\n- payments\n";
        return response;
      },
    });
    expectRefusedResult(
      await reviewInstalledValidation(
        staleCoverageHarness.coverage({ includeMigration: true })
      ),
      "coverage-unverified"
    );
    world.pr.body = staleBody;

    // Approval ledger interruption invalidates coverage history continuity.
    await updateApprovalLedger(dispatch, "removed");
    expectRefusedResult(
      await reviewInstalledValidation(
        coverageHarness.coverage({ includeMigration: true })
      ),
      "coverage-unverified"
    );

    expect(dispatch.posts).toHaveLength(dispatchPostsBefore);
    expect(coverageHarness.transport.writes).toBeEmpty();
    expect(world.sandbox.writes).toHaveLength(writesBefore);
  },
  timeout
);

test(
  "rejects malformed shapes, writer credentials, cross-choice fields, token collisions, proxies, and getters before any IO",
  async () => {
    const world = firstPublicationWorld(1, { installed: true });
    await publishFirstPreview(world);
    const coverage = await firstCoverage(world);
    const migrated = migrationRequest(
      coverage.sample.options,
      world.desired,
      world.journal
    );
    const dispatch = await dispatchFixture(
      { ...coverage, migrated },
      world.journal
    );
    const writesBefore = world.sandbox.writes.length;

    const harness = validationHarness(dispatch.options, {
      connections: connectionsFor(1),
      migrationSource: dispatch.options.migration,
      dispatchJournalToken: dispatch.options.dispatchJournalToken,
      e2eWorkflowId: dispatch.options.e2eWorkflowId,
    });

    const target = validationHost(harness.migrationTarget());
    const confirmation = validationHost(harness.migrationConfirmation());
    const selected = validationHost(
      harness.coverage({ includeMigration: true })
    );
    const first = validationHost(harness.coverage());
    const { direct, pooled } = target.drivers;
    const { readSchema } = confirmation.drivers;
    for (const { job, drivers, calls } of [
      target,
      confirmation,
      selected,
      first,
    ]) {
      expectRefusedResult(await reviewPreviewJob(job, drivers));
      for (const wrong of [
        { ...job, direct },
        { ...job, pooled },
        { ...job, readSchema },
        { ...job, authorizeMigration: () => true },
        { ...job, migration: { ...job.migration, readSchema } },
        { ...job, migration: { ...job.migration, authorize: "forbidden" } },
        { ...job, database: {} },
        { ...job, review: "installed" },
        new Proxy(job, {}),
      ]) {
        expectRefusedResult(await reviewInstalledPreviewJob(wrong, drivers));
      }
      for (const wrong of [
        { ...drivers, apply: () => true },
        { ...drivers, authorize: () => true },
        { ...drivers, readPr: () => true },
        { ...drivers, sendFrontend: undefined },
        new Proxy(drivers, {}),
      ]) {
        expectRefusedResult(await reviewInstalledPreviewJob(job, wrong));
      }
      expect(calls).toEqual({ sessions: 0, closed: 0, pull: 0, requests: 0 });
    }
    for (const [job, drivers] of [
      [target.job, confirmation.drivers],
      [confirmation.job, target.drivers],
      [first.job, selected.drivers],
      [selected.job, first.drivers],
      [selected.job, confirmation.drivers],
      [target.job, first.drivers],
      [first.job, target.drivers],
    ]) {
      expectRefusedResult(await reviewInstalledPreviewJob(job, drivers));
    }
    expectZeroValidationIo(harness.calls);

    const assertRejectedBeforeIo = async (
      label: string,
      input: object | null | undefined | string,
      expectedReason: string
    ) => {
      harness.resetCalls();
      const result = await reviewInstalledValidation(input);
      expect(result, label).toEqual({
        state: "refused",
        reason: expectedReason,
      });
      expectRefusedResult(result, expectedReason);
      expectZeroValidationIo(harness.calls);
    };

    // Unknown/missing review choice and non-object/Proxy top-level inputs.
    for (const [label, bad] of [
      ["null", null],
      ["undefined", undefined],
      ["string", "coverage"],
      ["array", []],
      ["proxy input", new Proxy(harness.migrationTarget(), {})],
      ["unknown review", { ...harness.migrationTarget(), review: "installed" }],
      [
        "missing review",
        (({ review: _r, ...rest }) => rest)(harness.migrationTarget()),
      ],
    ] as const) {
      await assertRejectedBeforeIo(label, bad, "controller-unconfigured");
    }

    // Getter on `review` or any field must never fire.
    let getterFired = false;
    const withReviewGetter = { ...harness.migrationTarget() };
    Object.defineProperty(withReviewGetter, "review", {
      enumerable: true,
      get() {
        getterFired = true;
        return "migration-target";
      },
    });
    await assertRejectedBeforeIo(
      "getter review",
      withReviewGetter,
      "controller-unconfigured"
    );
    expect(getterFired).toBe(false);

    const withFieldGetter = { ...harness.migrationTarget() };
    Object.defineProperty(withFieldGetter, "workflowId", {
      enumerable: true,
      get() {
        getterFired = true;
        return "123";
      },
    });
    await assertRejectedBeforeIo(
      "getter field",
      withFieldGetter,
      "migration-unverified"
    );
    expect(getterFired).toBe(false);

    // Mode off and untrusted run across all three choices.
    for (const make of [
      () => harness.migrationTarget(),
      () => harness.migrationConfirmation(),
      () => harness.coverage({ includeMigration: true }),
    ]) {
      const base = make();
      await assertRejectedBeforeIo(
        `mode-off (${base.review})`,
        {
          ...base,
          env: { ...base.env, WORKSPACE_PREVIEW_MODE: "off" },
        },
        "mode-off"
      );
      await assertRejectedBeforeIo(
        `bad run attempt (${base.review})`,
        {
          ...base,
          env: { ...base.env, GITHUB_RUN_ATTEMPT: "2" },
        },
        "request-unverified"
      );
      await assertRejectedBeforeIo(
        `bad head sha (${base.review})`,
        {
          ...base,
          env: { ...base.env, HEAD_SHA: "not-a-sha" },
        },
        "request-unverified"
      );
    }

    // Missing bindingJournalToken is always rejected before IO.
    const withoutBinding = (({ bindingJournalToken: _b, ...rest }) => rest)(
      harness.migrationTarget()
    );
    await assertRejectedBeforeIo(
      "missing bindingJournalToken",
      withoutBinding,
      "migration-unverified"
    );

    // Extra writer / forbidden fields rejected on every choice.
    const forbiddenExtras = {
      approvalWriterToken: "synthetic-writer-token",
      dispatchToken: "synthetic-dispatch-writer",
      statusToken: "synthetic-status-writer",
      statusJournalToken: "synthetic-status-journal",
      authorizeDispatch: async () => true,
      authorizeStatus: async () => true,
      database: {
        secretId: "p-database",
        version: "1",
        endpoint: "a".repeat(64),
      },
      requested: { flows: "none" },
      runs: [],
      extra: true,
    };
    for (const [key, value] of Object.entries(forbiddenExtras)) {
      await assertRejectedBeforeIo(
        `migration-target extra ${key}`,
        { ...harness.migrationTarget(), [key]: value },
        "migration-unverified"
      );
      await assertRejectedBeforeIo(
        `coverage extra ${key}`,
        { ...harness.coverage(), [key]: value },
        "coverage-unverified"
      );
    }

    // Cross-choice and choice-specific shape boundaries.
    const validTarget = harness.migrationTarget();
    await assertRejectedBeforeIo(
      "connection exceeds the UTF-8 byte limit",
      { ...validTarget, direct: Redacted.make("€".repeat(512)) },
      "migration-unverified"
    );
    await assertRejectedBeforeIo(
      "migration-target with migration",
      {
        ...validTarget,
        migration: harness.migrationConfirmation().migration,
      },
      "migration-unverified"
    );
    await assertRejectedBeforeIo(
      "migration-target with dispatchJournalToken",
      { ...validTarget, dispatchJournalToken: "synthetic-extra-dispatch" },
      "migration-unverified"
    );
    await assertRejectedBeforeIo(
      "migration-target with raw string direct",
      {
        ...validTarget,
        direct: Redacted.value(validTarget.direct),
      },
      "migration-unverified"
    );
    await assertRejectedBeforeIo(
      "migration-target with empty Redacted pooled",
      {
        ...validTarget,
        pooled: Redacted.make(""),
      },
      "migration-unverified"
    );
    await assertRejectedBeforeIo(
      "migration-target with Proxy Redacted direct",
      {
        ...validTarget,
        direct: new Proxy(validTarget.direct, {}),
      },
      "migration-unverified"
    );
    await assertRejectedBeforeIo(
      "migration-target with non-function sendFrontend",
      { ...validTarget, sendFrontend: "not-a-fn" },
      "migration-unverified"
    );

    // migration-confirmation rejects writer migration (apply/authorize) and bad plan/readSchema.
    const validConfirm = harness.migrationConfirmation();
    await assertRejectedBeforeIo(
      "migration-confirmation with writer migration",
      {
        ...validConfirm,
        migration: migrated.options.migration,
      },
      "migration-unverified"
    );
    await assertRejectedBeforeIo(
      "migration-confirmation with missing migration",
      (({ migration: _m, ...rest }) => rest)(validConfirm),
      "migration-unverified"
    );
    await assertRejectedBeforeIo(
      "migration-confirmation with bad plan digest",
      {
        ...validConfirm,
        migration: {
          ...validConfirm.migration,
          plan: { ...validConfirm.migration.plan, after_digest: "short" },
        },
      },
      "migration-unverified"
    );
    await assertRejectedBeforeIo(
      "migration-confirmation with Proxy readSchema",
      {
        ...validConfirm,
        migration: {
          ...validConfirm.migration,
          readSchema: new Proxy(validConfirm.migration.readSchema, {}),
        },
      },
      "migration-unverified"
    );

    // coverage rejects DB URLs, present-but-undefined migration, writer migration,
    // malformed e2eWorkflowId, and e2eWorkflowId === workflowId.
    const validCoverage = harness.coverage({ includeMigration: true });
    await assertRejectedBeforeIo(
      "coverage with direct/pooled DB URLs",
      {
        ...validCoverage,
        direct: validTarget.direct,
        pooled: validTarget.pooled,
      },
      "coverage-unverified"
    );
    await assertRejectedBeforeIo(
      "coverage with present undefined migration",
      { ...harness.coverage(), migration: undefined },
      "coverage-unverified"
    );
    await assertRejectedBeforeIo(
      "coverage with writer migration",
      { ...harness.coverage(), migration: migrated.options.migration },
      "coverage-unverified"
    );
    await assertRejectedBeforeIo(
      "coverage with malformed e2eWorkflowId",
      { ...harness.coverage(), e2eWorkflowId: "abc" },
      "coverage-unverified"
    );
    await assertRejectedBeforeIo(
      "coverage with e2eWorkflowId === workflowId",
      { ...harness.coverage(), e2eWorkflowId: validCoverage.workflowId },
      "controller-unconfigured"
    );

    // Token format & collision checks for base and choice-specific reader tokens.
    await assertRejectedBeforeIo(
      "migration-target colliding bindingJournalToken",
      {
        ...validTarget,
        bindingJournalToken: validTarget.approvalAccessToken,
      },
      "controller-unconfigured"
    );
    await assertRejectedBeforeIo(
      "migration-confirmation colliding migration.accessToken",
      {
        ...validConfirm,
        migration: {
          ...validConfirm.migration,
          accessToken: validConfirm.receiptAccessToken,
        },
      },
      "controller-unconfigured"
    );
    await assertRejectedBeforeIo(
      "migration-confirmation malformed migration.accessToken",
      {
        ...validConfirm,
        migration: {
          ...validConfirm.migration,
          accessToken: "invalid token",
        },
      },
      "controller-unconfigured"
    );
    await assertRejectedBeforeIo(
      "coverage colliding dispatchJournalToken with migration.accessToken",
      {
        ...validCoverage,
        dispatchJournalToken: validCoverage.migration.accessToken,
      },
      "controller-unconfigured"
    );
    await assertRejectedBeforeIo(
      "coverage colliding dispatchJournalToken with VERCEL_CLIENT_SECRET",
      {
        ...validCoverage,
        dispatchJournalToken: validCoverage.credentials.VERCEL_CLIENT_SECRET,
      },
      "controller-unconfigured"
    );
    await assertRejectedBeforeIo(
      "coverage malformed dispatchJournalToken",
      {
        ...validCoverage,
        dispatchJournalToken: "",
      },
      "controller-unconfigured"
    );

    expect(harness.transport.writes).toBeEmpty();
    expect(world.sandbox.writes).toHaveLength(writesBefore);
  },
  timeout
);
