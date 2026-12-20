import { expect, test } from "bun:test";

const { planRequestedPreviewE2E: plan } = await import(
  new URL("./plan-preview-e2e.mjs", import.meta.url).href
);
const { requestedFlows, publishedFlows } = await import(
  new URL("./plan-preview-e2e.test-utils.mjs", import.meta.url).href
);
const {
  dispatchFixture,
  completeConfirmedRun,
  updateApprovalLedger,
  waitNextSecond,
} = await import(
  new URL("./dispatch-preview-e2e.test-utils.mjs", import.meta.url).href
);
const { independentReopenings } = await import(
  new URL("./reopen-updated-preview.test-utils.mjs", import.meta.url).href
);

const refused = { state: "unknown", reason: "coverage-unverified" };

test("only verified execution against this protected generation can reduce the live selection", async () => {
  const f = await dispatchFixture();
  const { options, pr, history, target, mock, commits } = f;
  const untrusted = () => ({
    ...options,
    requested: { flows: "none" },
    runs: [{ state: "passed", flows: "all" }],
    coverage: "covered",
  });
  const before = mock.writes.length;
  expect(await plan(untrusted())).toEqual({ state: "missing", flows: "admin" });
  expect(commits.length).toBeGreaterThanOrEqual(4);
  expect(
    history.calls.filter((call: string) => call.includes("/runs?"))
  ).toHaveLength(4);
  history.make({ forTarget: { ...target, generation: "5".repeat(64) } });
  expect(await plan(untrusted())).toEqual({ state: "missing", flows: "admin" });

  // An unconfirmed GitHub run without dispatch/start proof receives no credit.
  history.make();
  expect(await plan(untrusted())).toEqual(refused);
  history.records.pop();

  await completeConfirmedRun(f);
  const writesAfterFirst = mock.writes.length;
  expect(await plan(untrusted())).toEqual({ state: "covered" });
  pr.body = "## E2E flows\n- admin\n- payments\n";
  expect(await plan(untrusted())).toEqual({
    state: "missing",
    flows: "payments",
  });
  await completeConfirmedRun(f, { state: "failed" });
  const writesAfterSecond = mock.writes.length;
  expect(await plan(untrusted())).toEqual({
    state: "rerun-required",
    flows: "payments",
  });
  pr.body = "## E2E flows\n- admin\n";
  expect(await plan(untrusted())).toEqual({ state: "covered" });
  history.make({ state: "running", flows: "payments" });
  expect(await plan(untrusted())).toEqual({ state: "wait" });
  expect(mock.writes).toHaveLength(writesAfterSecond);
  expect(writesAfterFirst).toBe(before);
}, 90000);

test("a manual preview still probes and never looks up an E2E workflow or a commit-wide status", async () => {
  const { input, pr, sample, history, commits } = await requestedFlows();
  const before = sample.probes.length;
  delete input.e2eWorkflowId;
  delete input.dispatchJournalToken;
  pr.body = "## E2E flows\n- none\n";
  expect(await plan(input)).toEqual({ state: "skipped", reason: "no-demand" });
  expect(sample.probes).toHaveLength(before);
  pr.labels = [{ name: "workspace-preview" }];
  expect(await plan(input)).toEqual({ state: "preview-only" });
  expect(sample.probes).toHaveLength(before + 1);
  sample.hooks.probe = () => new Response(null, { status: 500 });
  expect(await plan(input)).toEqual(refused);
  expect(commits).toEqual([]);
  expect(history.calls).toEqual([]);
}, 60000);

test("a sibling on the same head blocks a commit-wide verdict even if this PR passed", async () => {
  const f = await dispatchFixture();
  await completeConfirmedRun(f);
  const { options, history, owners, pr } = f;
  const callsBefore = history.calls.length;
  owners.push({
    ...pr,
    number: 2,
    draft: true,
    head: { ...pr.head, ref: "feature/second" },
  });
  expect(await plan(options)).toEqual({
    state: "blocked",
    reason: "shared-head",
  });
  expect(history.calls).toHaveLength(callsBefore);
  owners.pop();
  expect(await plan(options)).toEqual({ state: "covered" });
}, 60000);

test("a published update requires new runs and loses evidence when its progress history changes", async () => {
  const ready = await independentReopenings("publishing");
  const stage = ready();
  const coverage = await publishedFlows({
    pr: stage.prior.pr,
    options: stage.options,
    run: stage.prior.run,
  });
  const f = await dispatchFixture(coverage);
  const { options, history, target } = f;
  history.make({ forTarget: { ...target, head_sha: "a".repeat(40) } });
  expect(await plan(options)).toEqual({ state: "missing", flows: "admin" });
  await completeConfirmedRun(f);
  expect(await plan(options)).toEqual({ state: "covered" });
  history.hooks.read = () => {
    stage.progress("publishing").live = undefined;
  };
  expect(await plan(options)).toEqual(refused);
  expect(stage.writes).toEqual([]);
  expect(stage.mutations).toEqual([]);
}, 90000);

test("late changes to approvals, the lease, demand, ownership or run evidence cannot restore a status", async () => {
  for (const change of [
    "approvals",
    "lease",
    "demand",
    "owner",
    "new run",
    "lost history",
    "late lease",
    "lost start",
    "lost approval continuity",
  ]) {
    const f = await dispatchFixture();
    await completeConfirmedRun(f);
    const { options, pr, owners, history, hooks, sample, dispatchHooks } = f;
    let ownerCalls = 0;
    let workflowReads = 0;
    let startReads = 0;
    hooks.owners = () => {
      ownerCalls++;
      if (ownerCalls === 3 && change === "owner")
        owners.push({ ...pr, number: 2, head: { ...pr.head, ref: "other" } });
      if (ownerCalls === 4 && change === "late lease")
        sample.run.lease.acquired = false;
    };
    history.hooks.read = (path: string) => {
      if (!path.startsWith("workflows/workspace")) return;
      workflowReads++;
      if (workflowReads !== 3) return;
      if (change === "approvals")
        sample.hooks.read = (url: URL) =>
          url.host === "storage.googleapis.com"
            ? new Response(null, { status: 403 })
            : undefined;
      if (change === "lease") sample.run.lease.acquired = false;
      if (change === "demand") pr.body = "## E2E flows\n- all\n";
      if (change === "new run") history.make({ state: "running" });
      if (change === "lost history") return new Response(null, { status: 403 });
    };
    dispatchHooks.startRead = async () => {
      startReads++;
      if (startReads !== 2) return;
      if (change === "lost start") f.started(0).stored.live = undefined;
      if (change === "lost approval continuity") {
        await updateApprovalLedger(f, "removed");
      }
    };
    expect(await plan(options), change).toEqual(refused);
  }
}, 120000);

test("no PR-supplied run list, readiness result or connection can authorize coverage", async () => {
  const { input, pr, sample, history, commits } = await requestedFlows();
  const before = sample.probes.length;
  const supplied = {
    state: "covered",
    runs: [],
    observed: { state: "verified" },
  };
  for (const body of [
    "",
    "## E2E flows\n- none\n- admin\n",
    "## E2E flows\n- adminx\n",
  ]) {
    pr.body = body;
    expect(await plan({ ...input, ...supplied })).toEqual(refused);
  }
  expect(sample.probes).toHaveLength(before);
  pr.body = "## E2E flows\n- all\n";
  sample.hooks.probe = () => new Response(null, { status: 500 });
  expect(await plan({ ...input, ...supplied })).toEqual(refused);
  expect(commits).toEqual([]);
  expect(history.calls).toEqual([]);
  delete sample.hooks.probe;
  expect(await plan({ ...input, e2eWorkflowId: undefined })).toEqual(refused);
  for (const badToken of [
    undefined,
    input.approvalAccessToken,
    input.sandboxAccessToken,
    input.changeAccessToken,
    input.progressAccessToken,
    input.credentials.GH_TOKEN,
    input.credentials.NEON_API_KEY,
    input.credentials.VERCEL_CLIENT_SECRET,
  ]) {
    expect(
      await plan({ ...input, ...supplied, dispatchJournalToken: badToken })
    ).toEqual(refused);
  }
  expect(
    await plan({
      ...input,
      ...supplied,
      get direct() {
        throw new Error("never read migration connections");
      },
    })
  ).toEqual({ state: "missing", flows: "all" });
}, 60000);

test("superseded runs do not count as coverage and preserve prior-start proofs across edits", async () => {
  const f = await dispatchFixture();
  const superseded = f.history.make({ state: "superseded", flows: "admin" });
  expect(await plan(f.options)).toEqual({ state: "missing", flows: "admin" });
  await waitNextSecond(superseded.run.updated_at);
  await completeConfirmedRun(f);
  expect(await plan(f.options)).toEqual({ state: "covered" });
  f.pr.body = "## E2E flows\n- admin\n- payments\n";
  expect(await plan(f.options)).toEqual({
    state: "missing",
    flows: "payments",
  });
  // Removing the superseded run breaks prior-start proof for the confirmed run.
  f.history.records.shift();
  expect(await plan(f.options)).toEqual(refused);
}, 90000);
