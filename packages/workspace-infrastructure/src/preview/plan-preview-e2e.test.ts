import { expect, test } from "bun:test";

const { planRequestedPreviewE2E: plan } = await import(
  new URL("./plan-preview-e2e.mjs", import.meta.url).href
);
const { requestedFlows, publishedFlows } = await import(
  new URL("./plan-preview-e2e.test-utils.mjs", import.meta.url).href
);
const { independentReopenings } = await import(
  new URL("./reopen-updated-preview.test-utils.mjs", import.meta.url).href
);

const refused = { state: "unknown", reason: "coverage-unverified" };

test("only verified execution against this protected generation can reduce the live selection", async () => {
  const { input, pr, history, target, mock, commits } = await requestedFlows();
  const before = mock.writes.length;
  const untrusted = {
    ...input,
    requested: { flows: "none" },
    runs: [{ state: "passed", flows: "all" }],
    coverage: "covered",
  };
  expect(await plan(untrusted)).toEqual({ state: "missing", flows: "admin" });
  expect(commits.length).toBeGreaterThanOrEqual(4);
  expect(
    history.calls.filter((call: string) => call.includes("/runs?"))
  ).toHaveLength(4);
  history.make({ forTarget: { ...target, generation: "5".repeat(64) } });
  expect(await plan(untrusted)).toEqual({ state: "missing", flows: "admin" });
  history.make();
  expect(await plan(untrusted)).toEqual({ state: "covered" });
  pr.body = "## E2E flows\n- admin\n- payments\n";
  expect(await plan(untrusted)).toEqual({
    state: "missing",
    flows: "payments",
  });
  history.make({ state: "failed", flows: "payments" });
  expect(await plan(untrusted)).toEqual({
    state: "rerun-required",
    flows: "payments",
  });
  pr.body = "## E2E flows\n- admin\n";
  expect(await plan(untrusted)).toEqual({ state: "covered" });
  history.make({ state: "running", flows: "payments" });
  expect(await plan(untrusted)).toEqual({ state: "wait" });
  expect(mock.writes).toHaveLength(before);
}, 60000);

test("a manual preview still probes and never looks up an E2E workflow or a commit-wide status", async () => {
  const { input, pr, sample, history, commits } = await requestedFlows();
  const before = sample.probes.length;
  delete input.e2eWorkflowId;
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
  const { input, history, owners, pr } = await requestedFlows();
  history.make();
  owners.push({
    ...pr,
    number: 2,
    draft: true,
    head: { ...pr.head, ref: "feature/second" },
  });
  expect(await plan(input)).toEqual({
    state: "blocked",
    reason: "shared-head",
  });
  expect(history.calls).toEqual([]);
  owners.pop();
  expect(await plan(input)).toEqual({ state: "covered" });
}, 60000);

test("a published update requires new runs and loses evidence when its progress history changes", async () => {
  const ready = await independentReopenings("publishing");
  const stage = ready();
  const { input, history, target } = await publishedFlows({
    pr: stage.prior.pr,
    options: stage.options,
  });
  history.make({ forTarget: { ...target, head_sha: "a".repeat(40) } });
  expect(await plan(input)).toEqual({ state: "missing", flows: "admin" });
  history.make();
  expect(await plan(input)).toEqual({ state: "covered" });
  history.hooks.read = () => {
    stage.progress("publishing").live = undefined;
  };
  expect(await plan(input)).toEqual(refused);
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
  ]) {
    const { input, pr, owners, history, hooks, sample } =
      await requestedFlows();
    history.make();
    hooks.owners = (index: number) => {
      if (index === 3 && change === "owner")
        owners.push({ ...pr, number: 2, head: { ...pr.head, ref: "other" } });
      if (index === 4 && change === "late lease")
        sample.run.lease.acquired = false;
    };
    history.hooks.read = (path: string, calls: string[]) => {
      if (!path.startsWith("workflows/workspace")) return;
      const reads = calls.filter((item: string) => item === path).length;
      if (reads !== 3) return;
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
    expect(await plan(input), change).toEqual(refused);
  }
}, 60000);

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
  expect(
    await plan({
      ...input,
      ...supplied,
      get direct() {
        throw new Error("never read migration connections");
      },
    })
  ).toEqual({ state: "missing", flows: "all" });
}, 30000);
