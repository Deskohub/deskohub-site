import { expect, test } from "bun:test";

const { dispatchRequestedPreviewE2E: dispatch } = await import(
  new URL("./plan-preview-e2e.mjs", import.meta.url).href
);
const { dispatchFixture } = await import(
  new URL("./dispatch-preview-e2e.test-utils.mjs", import.meta.url).href
);

const refused = { state: "unknown", reason: "dispatch-unverified" };

test("only the untested part of a live request can start on the approved generation", async () => {
  const { options, pr, history, journal, record, target, decisions, posts } =
    await dispatchFixture();
  pr.body = "## E2E flows\n- admin\n- payments\n";
  history.make({ flows: "admin" });
  expect(
    await dispatch({
      ...options,
      flows: "all",
      target: {},
      runs: [],
      intentGeneration: "42",
    })
  ).toEqual({
    state: "dispatched",
    run_id: "101",
    flows: "payments",
  });
  expect(journal.uploads()).toHaveLength(1);
  expect(posts).toHaveLength(1);
  const { name, entry, stored } = record();
  expect(name).toBe(
    [
      "preview-e2e-dispatches/v1",
      target.environment_id,
      pr.head.sha,
      target.generation,
      `${entry.history_digest}.json`,
    ].join("/")
  );
  expect(posts[0].inputs).toEqual({
    sha: pr.head.sha,
    ref: pr.head.ref,
    url: expect.stringMatching(/^https:\/\/[a-z\d-]+\.vercel\.app$/),
    flows: "payments",
    preview_pr: String(pr.number),
    preview_generation: target.generation,
    preview_deployment: target.deployment_id,
    preview_target: expect.stringMatching(/^[a-f0-9]{64}$/),
    preview_history: entry.history_digest,
    preview_intent: stored.live.generation,
  });
  expect(entry.requested_flows).toBe("payments,admin");
  expect(entry.flows).toBe("payments");
  expect(entry.controller_sha).toBe(options.env.GITHUB_WORKFLOW_SHA);
  expect(entry.run_id).toBe(options.env.GITHUB_RUN_ID);
  expect(entry.e2e_workflow_id).toBe(options.e2eWorkflowId);
  expect(entry.publication_digest).toMatch(/^[a-f0-9]{64}$/);
  expect(decisions.length).toBeGreaterThanOrEqual(2);
  for (const decision of decisions) {
    expect(Object.isFrozen(decision)).toBe(true);
    expect(decision).toEqual(decisions[0]);
    expect(decision).toEqual({
      ...target,
      head_ref: pr.head.ref,
      workflow_id: entry.workflow_id,
      run_id: entry.run_id,
      run_attempt: "1",
      controller_sha: entry.controller_sha,
      e2e_workflow_id: entry.e2e_workflow_id,
      approval_generation: entry.approval_generation,
      requested_flows: entry.requested_flows,
      flows: entry.flows,
      history_digest: entry.history_digest,
      publication_digest: entry.publication_digest,
      repository_id: entry.repository_id,
    });
  }
  expect(await dispatch(options)).toEqual({ state: "wait" });
  expect(journal.uploads()).toHaveLength(1);
  expect(posts).toHaveLength(1);
}, 60000);

test("a lost response cannot be replayed by editing the selected flows", async () => {
  const { options, dispatchHooks, pr, journal, posts } =
    await dispatchFixture();
  dispatchHooks.send = () => {
    throw new Error("unconfirmed");
  };
  expect(await dispatch(options)).toEqual(refused);
  expect(posts).toHaveLength(1);
  delete dispatchHooks.send;
  pr.body = "## E2E flows\n- all\n";
  expect(await dispatch(options)).toEqual(refused);
  expect(posts).toHaveLength(1);
  expect(journal.uploads()).toHaveLength(1);
}, 60000);

test("a label alone proves readiness and a body alone can request tests, while a shared head cannot dispatch", async () => {
  const { options, pr, journal, posts, history, decisions, owners, sample } =
    await dispatchFixture();
  const probes = sample.probes.length;
  pr.body = "## E2E flows\n- none\n";
  expect(await dispatch(options)).toEqual({
    state: "skipped",
    reason: "no-demand",
  });
  expect(sample.probes.length).toBe(probes);
  pr.labels = [{ name: "workspace-preview" }];
  expect(await dispatch(options)).toEqual({ state: "preview-only" });
  expect(sample.probes.length).toBeGreaterThan(probes);
  expect(history.calls).toEqual([]);
  pr.labels = [];
  pr.body = "## E2E flows\n- all\n";
  owners.push({ ...pr, number: 2, head: { ...pr.head, ref: "other" } });
  expect(await dispatch(options)).toEqual({
    state: "blocked",
    reason: "shared-head",
  });
  owners.pop();
  history.make({ flows: "all" });
  expect(await dispatch(options)).toEqual({ state: "covered" });
  history.make({ flows: "admin", state: "failed" });
  expect(await dispatch(options)).toEqual({
    state: "rerun-required",
    flows: "admin",
  });
  history.make({ state: "running" });
  expect(await dispatch(options)).toEqual({ state: "wait" });
  expect(posts).toEqual([]);
  expect(decisions).toEqual([]);
  expect(journal.calls).toEqual([]);
}, 60000);

test("concurrent dispatchers see one journal generation and send at most once", async () => {
  const { options, journal, posts } = await dispatchFixture();
  const results = await Promise.all([dispatch(options), dispatch(options)]);
  expect(
    results.filter((result) => result.state === "dispatched")
  ).toHaveLength(1);
  expect(posts).toHaveLength(1);
  const name = journal.uploads()[0].url.searchParams.get("name");
  expect(journal.at(name).noncurrent).toEqual([]);
}, 60000);

test("approval is specific to the missing selection and is still required after upload", async () => {
  const { options, journal, posts, dispatchHooks } = await dispatchFixture();
  for (const answer of [
    () => false,
    () => 1,
    () => {
      throw new Error("review withdrawn");
    },
  ]) {
    dispatchHooks.approve = answer;
    expect(await dispatch(options)).toEqual(refused);
  }
  expect(journal.uploads()).toHaveLength(0);
  dispatchHooks.approve = () => journal.uploads().length === 0;
  expect(await dispatch(options)).toEqual(refused);
  expect(journal.uploads()).toHaveLength(1);
  expect(posts).toHaveLength(0);
}, 60000);

test.each([
  "selection",
  "moved",
  "another PR",
  "completed run",
  "active run",
  "missing approvals",
  "lost lease",
  "rewritten intent",
  "missing intent",
  "lost upload",
  "late lease",
  "main moved",
  "late publication",
  "late result",
  "late owner",
])(
  "a change after the intent stops dispatch for %s",
  async (change) => {
    const f = await dispatchFixture();
    const {
      pr,
      history,
      sample,
      options,
      owners,
      dispatchHooks,
      journal,
      posts,
      record,
      branch,
    } = f;
    const original = pr.head.sha;
    dispatchHooks.stored = () => {
      if (change === "selection") pr.body = "## E2E flows\n- all\n";
      if (change === "moved") pr.head.sha = "c".repeat(40);
      if (change === "another PR")
        owners.push({ ...pr, number: 2, head: { ...pr.head, ref: "other" } });
      if (change === "completed run") history.make();
      if (change === "active run")
        history.make({ state: "running", flows: "payments" });
      if (change === "missing approvals")
        sample.hooks.read = (url: URL) =>
          url.host === "storage.googleapis.com"
            ? new Response(null, { status: 403 })
            : undefined;
      if (change === "lost lease") sample.run.lease.acquired = false;
      if (change === "rewritten intent")
        journal.write(record().name, record().stored.live.bytes);
      if (change === "missing intent") record().stored.live = undefined;
      if (change === "lost upload") throw new Error("writer disconnected");
    };
    let afterFinalRead = false;
    dispatchHooks.branch = () => {
      dispatchHooks.journalRead = () => {
        if (afterFinalRead) return;
        afterFinalRead = true;
        if (change === "late publication") {
          sample.hooks.read = (url: URL) =>
            url.host === "storage.googleapis.com"
              ? new Response(null, { status: 403 })
              : undefined;
        }
        if (change === "late result") history.make({ flows: "admin" });
        if (change === "late owner")
          owners.push({
            ...pr,
            number: 2,
            head: { ...pr.head, ref: "other" },
          });
      };
    };
    dispatchHooks.approve = () => {
      if (afterFinalRead && change === "late lease")
        sample.run.lease.acquired = false;
      if (afterFinalRead && change === "main moved")
        branch.commit.sha = "9".repeat(40);
      return true;
    };
    expect(await dispatch(options)).toEqual(refused);
    expect(journal.uploads()).toHaveLength(1);
    expect(posts).toHaveLength(0);
    if (change === "lost upload") {
      pr.head.sha = original;
      expect(await dispatch(options)).toEqual(refused);
      expect(journal.uploads()).toHaveLength(1);
      expect(posts).toHaveLength(0);
    }
  },
  60000
);

test.each([
  "run predates intent",
  "other dispatch",
  "lost lease",
  "changed demand",
  "shared",
  "intent disappeared",
])(
  "an accepted POST is unconfirmed after %s",
  async (change) => {
    const {
      options,
      pr,
      owners,
      dispatchHooks,
      posts,
      sample,
      record,
      history,
    } = await dispatchFixture();
    dispatchHooks.sent = (run: { created_at: string }) => {
      if (change === "run predates intent")
        run.created_at = "2026-12-15T16:52:29Z";
      if (change === "other dispatch") history.make({ flows: "payments" });
      if (change === "lost lease") sample.run.lease.acquired = false;
      if (change === "changed demand") pr.body = "## E2E flows\n- all\n";
      if (change === "shared")
        owners.push({ ...pr, number: 2, head: { ...pr.head, ref: "other" } });
      if (change === "intent disappeared") record().stored.live = undefined;
    };
    expect(await dispatch(options)).toEqual(refused);
    expect(posts).toHaveLength(1);
  },
  60000
);

test("the permission, readers and dispatch grants cannot substitute for one another", async () => {
  const { options, posts, journal, decisions } = await dispatchFixture();
  const tokens = [
    options.approvalAccessToken,
    options.sandboxAccessToken,
    options.changeAccessToken,
    options.progressAccessToken,
    options.credentials.GH_TOKEN,
    options.credentials.NEON_API_KEY,
    options.credentials.VERCEL_CLIENT_SECRET,
  ];
  for (const field of ["dispatchToken", "dispatchJournalToken"]) {
    for (const token of [
      ...tokens,
      undefined,
      field === "dispatchToken"
        ? options.dispatchJournalToken
        : options.dispatchToken,
    ]) {
      expect(await dispatch({ ...options, [field]: token })).toEqual(refused);
    }
  }
  expect(await dispatch({ ...options, authorizeDispatch: undefined })).toEqual(
    refused
  );
  expect(
    await dispatch({ ...options, e2eWorkflowId: options.workflowId })
  ).toEqual(refused);
  expect(posts).toEqual([]);
  expect(journal.calls).toEqual([]);
  expect(decisions).toEqual([]);
}, 90000);

test("the next approved publication runs its own selection even when the previous generation passed everything", async () => {
  const { publishedFlows } = await import(
    new URL("./plan-preview-e2e.test-utils.mjs", import.meta.url).href
  );
  const { independentReopenings } = await import(
    new URL("./reopen-updated-preview.test-utils.mjs", import.meta.url).href
  );
  const ready = await independentReopenings("publishing");
  const stage = ready();
  const coverage = await publishedFlows({
    pr: stage.prior.pr,
    options: stage.options,
  });
  const { options, history, target, record, posts } =
    await dispatchFixture(coverage);
  history.make({
    flows: "all",
    forTarget: {
      ...target,
      head_sha: "a".repeat(40),
      generation: "2".repeat(64),
    },
  });
  expect(await dispatch(options)).toEqual({
    state: "dispatched",
    run_id: "101",
    flows: "admin",
  });
  expect(record().entry.head_sha).toBe(target.head_sha);
  expect(posts[0].inputs.preview_generation).toBe(target.generation);
  expect(stage.writes).toEqual([]);
  expect(stage.mutations).toEqual([]);
  const changed = ready();
  const fresh = await dispatchFixture(
    await publishedFlows({ pr: changed.prior.pr, options: changed.options })
  );
  fresh.dispatchHooks.stored = () => {
    changed.progress("publishing").live = undefined;
  };
  expect(await dispatch(fresh.options)).toEqual(refused);
  expect(fresh.posts).toHaveLength(0);
  expect(fresh.journal.uploads()).toHaveLength(1);
}, 90000);

test("a dispatch after an actual earlier pass covers only what changed in the selection", async () => {
  const { options, history, pr, journal, record, posts } =
    await dispatchFixture();
  expect(await dispatch(options)).toEqual({
    state: "dispatched",
    run_id: "100",
    flows: "admin",
  });
  const [{ run, jobs }] = history.records;
  expect(run.id).toBe(100);
  expect(run.status).toBe("in_progress");
  run.status = "completed";
  run.conclusion = "success";
  for (const job of jobs) {
    job.started_at = run.run_started_at;
    job.completed_at = run.updated_at;
  }
  expect(await dispatch(options)).toEqual({ state: "covered" });
  pr.body = "## E2E flows\n- admin\n- payments\n";
  expect(await dispatch(options)).toEqual({
    state: "dispatched",
    run_id: "101",
    flows: "payments",
  });
  expect(journal.uploads()).toHaveLength(2);
  expect(record(0).entry.history_digest).not.toEqual(
    record(1).entry.history_digest
  );
  expect(record(0).entry.publication_digest).toBe(
    record(1).entry.publication_digest
  );
  expect(
    posts.map((post: { inputs: { flows: string } }) => post.inputs.flows)
  ).toEqual(["admin", "payments"]);
}, 60000);
