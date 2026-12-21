import { expect, test } from "bun:test";

const { publishFixture, changeOtherApproval, attachStatusPublisher } =
  await import(
    new URL("./publish-preview-e2e-status.test-utils.mjs", import.meta.url).href
  );
const { publishPreviewE2EStatus: publish, dispatchRequestedPreviewE2E } =
  await import(new URL("./plan-preview-e2e.mjs", import.meta.url).href);
const refused = { state: "unknown", reason: "status-unverified" };

for (const [result, kind, verdict, description] of [
  [
    "success",
    "passed",
    "success",
    "Protected preview E2E passed [flows: admin]",
  ],
  [
    "failure",
    "failed",
    "failure",
    "Protected preview E2E failed [flows: admin]",
  ],
  [
    "label",
    "skipped-none",
    "success",
    "Protected preview E2E skipped [flows: none]",
  ],
] as const) {
  test("one verified status for " +
    result +
    " on the approved deployment", async () => {
    const f = await publishFixture(result);
    const {
      writer,
      status: { posts, decisions },
      target,
      pr,
    } = f;
    const flows = result === "label" ? "none" : "admin";
    expect(await publish(writer)).toEqual({ state: "published", kind, flows });
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe(
      "https://api.github.com/repos/Deskohub/deskohub-site/statuses/" +
        pr.head.sha
    );
    expect(posts[0].body).toEqual({
      state: verdict,
      description,
      context: "Workspace E2E",
      target_url:
        "https://github.com/Deskohub/deskohub-site/actions/runs/" +
        writer.env.GITHUB_RUN_ID,
    });
    expect(decisions.length).toBeGreaterThan(1);
    expect(decisions[0]).toMatchObject({
      ...target,
      kind,
      flows,
      run_id: writer.env.GITHUB_RUN_ID,
    });
    expect(f.status.intents()).toHaveLength(1);
    expect(f.status.intent()).toEqual({
      schema: "workspace-preview-status/v1",
      ...decisions[0],
      observed_at: expect.any(String),
    });
    expect(await publish(writer)).toEqual({ state: "unchanged", kind, flows });
    expect(f.status.intents()).toHaveLength(1);
    expect(posts).toHaveLength(1);
  }, 90000);
}

test("the same failed subset under an expanded selection cannot confirm the earlier status", async () => {
  const f = await publishFixture("failure");
  const failed = { kind: "failed", flows: "admin" };
  expect(await publish(f.writer)).toEqual({ state: "published", ...failed });
  expect(await publish(f.writer)).toEqual({ state: "unchanged", ...failed });
  f.pr.body = "## E2E flows\n- admin\n- payments\n";
  expect(await publish(f.writer)).toEqual(refused);
  expect(f.status.posts).toHaveLength(1);
  expect(f.status.intents()).toHaveLength(1);
  expect(f.status.receipts()).toHaveLength(1);
}, 90000);

test("a sibling approval leaves the confirmed verdict usable without a repeat dispatch", async () => {
  const f = await publishFixture();
  const { after } = await changeOtherApproval(f);
  expect(
    await dispatchRequestedPreviewE2E({
      ...f.writer,
      dispatchToken: f.options.dispatchToken,
      authorizeDispatch: f.options.authorizeDispatch,
    })
  ).toEqual({ state: "covered" });
  expect(await publish(f.writer)).toEqual({
    state: "published",
    kind: "passed",
    flows: "admin",
  });
  expect(f.status.decisions[0].approval_generation).toBe(after.generation);
  expect(f.status.posts).toHaveLength(1);
}, 90000);

for (const interruption of ["removed", "replaced", "unreadable"]) {
  test(`a restored ledger row cannot cover ${interruption} approval history`, async () => {
    const f = await publishFixture();
    await changeOtherApproval(f, interruption);
    expect(await publish(f.writer)).toEqual(refused);
    expect(f.status.posts).toHaveLength(0);
    expect(f.status.decisions).toEqual([]);
  }, 90000);
}

test("the run link must belong to this fresh verification even after an identical verdict", async () => {
  const { status } = await import(
    new URL(
      "../../../../.github/actions/workspace-backend-preview/preview-commit-status.test-utils.mjs",
      import.meta.url
    ).href
  );
  const f = await publishFixture();
  f.status.state.statuses = [
    status(77, "2026-11-02T03:12:34Z", {
      state: "success",
      description: "Protected preview E2E passed [flows: admin]",
    }),
  ];
  expect(await publish(f.writer)).toEqual({
    state: "published",
    kind: "passed",
    flows: "admin",
  });
  expect(f.status.posts).toHaveLength(1);
  expect(f.status.posts[0].body.target_url).toEndWith(
    `/runs/${f.writer.env.GITHUB_RUN_ID}`
  );
}, 60000);

test("only confirmed jobs count, including earlier results on this deployment", async () => {
  const f = await publishFixture();
  const { writer, record, started, controller, history, status } = f;
  const reject = async () => expect(await publish(writer)).toEqual(refused);
  for (const item of [record(), started()]) {
    const { stored } = item;
    const live = stored.live;
    stored.live = undefined;
    await reject();
    stored.live = live;
    stored.noncurrent.push({ ...live, generation: "7891" });
    await reject();
    stored.noncurrent.pop();
  }
  controller.conclusion = "cancelled";
  await reject();
  controller.conclusion = "success";
  const jobs = history.records[0].jobs;
  const last = jobs.pop();
  await reject();
  jobs.push(last);
  history.make({ flows: "payments", id: 104 });
  f.pr.body = "## E2E flows\n- admin\n- payments\n";
  await reject();
  expect(status.posts).toHaveLength(0);
  expect(status.decisions).toEqual([]);
  history.records.pop();
  expect(await publish(writer)).toEqual({
    state: "missing",
    flows: "payments",
  });
  expect(status.posts).toHaveLength(0);
  expect(f.posts).toHaveLength(1);
}, 60000);

test("a label alone must never cover an unresolved failed or running test", async () => {
  const { status } = await import(
    new URL(
      "../../../../.github/actions/workspace-backend-preview/preview-commit-status.test-utils.mjs",
      import.meta.url
    ).href
  );
  const f = await publishFixture("label");
  const latest = status(42, "2026-12-01T10:00:00Z", {
    state: "success",
    description: "Protected preview E2E skipped [flows: none]",
  });
  for (const prior of [
    status(41, "2026-12-01T09:00:00Z", {
      state: "failure",
      description: "Protected preview E2E failed [flows: payments]",
    }),
    status(41, "2026-12-01T09:00:00Z", {
      state: "pending",
      target_url: "https://github.com/Deskohub/deskohub-site/actions/runs/99",
    }),
  ]) {
    for (const rows of [[prior], [latest, prior]]) {
      f.status.state.statuses = rows;
      expect(await publish(f.writer)).toEqual(refused);
    }
  }
  f.status.state.statuses = [];
  f.history.make({ state: "running" });
  expect(await publish(f.writer)).toEqual(refused);
  f.history.records.pop();
  f.pr.labels = [];
  expect(await publish(f.writer)).toEqual({
    state: "skipped",
    reason: "no-demand",
  });
  expect(f.status.posts).toEqual([]);
}, 60000);

test("a separate writer and review must be available before reading private confirmations", async () => {
  const f = await publishFixture();
  const { writer, status, dispatchHooks } = f;
  let privateReads = 0;
  dispatchHooks.startRead = () => {
    privateReads++;
  };
  for (const change of [
    { authorizeStatus: null },
    { statusJournalToken: undefined },
    { statusJournalToken: writer.statusToken },
    { statusJournalToken: writer.migration.accessToken },
    { statusJournalToken: writer.receiptAccessToken },
    { statusJournalToken: writer.dispatchJournalToken },
    { statusJournalToken: writer.credentials.GH_TOKEN },
    { statusJournalToken: writer.credentials.VERCEL_CLIENT_SECRET },
    { statusJournalToken: writer.changeAccessToken },
    { statusJournalToken: writer.progressAccessToken },
    { statusJournalToken: writer.sandboxAccessToken },
    { statusJournalToken: writer.approvalAccessToken },
    { statusJournalToken: writer.credentials.NEON_API_KEY },
    { statusToken: writer.dispatchJournalToken },
    { statusToken: writer.credentials.GH_TOKEN },
    { statusToken: writer.credentials.VERCEL_CLIENT_SECRET },
    { statusToken: writer.changeAccessToken },
    { statusToken: writer.progressAccessToken },
    { statusToken: writer.sandboxAccessToken },
    { statusToken: writer.approvalAccessToken },
    { statusToken: writer.credentials.NEON_API_KEY },
  ]) {
    expect(await publish({ ...writer, ...change })).toEqual(refused);
  }
  expect(status.posts).toEqual([]);
  expect(privateReads).toBe(0);
  expect(status.calls).toEqual([]);
}, 60000);

test("a second PR on this head or a pending run keeps the commit status untouched", async () => {
  const f = await publishFixture("running");
  expect(await publish(f.writer)).toEqual({ state: "wait" });
  f.owners.push({ ...structuredClone(f.pr), number: 2, draft: true });
  expect(await publish(f.writer)).toEqual({
    state: "blocked",
    reason: "shared-head",
  });
  f.owners.pop();
  f.pr.body = "## E2E flows\n- none\n- admin\n";
  expect(await publish(f.writer)).toEqual(refused);
  expect(f.status.calls).toHaveLength(0);
  expect(f.status.decisions).toHaveLength(0);
}, 60000);

test("the confirmed run set still includes the starts used to decide what was missing", async () => {
  const f = await publishFixture();
  f.history.make({ revision: "e".repeat(40), state: "superseded", id: 107 });
  expect(await publish(f.writer)).toEqual(refused);
  expect(f.status.posts).toHaveLength(0);
}, 60000);

test("an updated environment must also keep its proof of publication", async () => {
  const { publishedFlows } = await import(
    new URL("./plan-preview-e2e.test-utils.mjs", import.meta.url).href
  );
  const { independentReopenings } = await import(
    new URL("./reopen-updated-preview.test-utils.mjs", import.meta.url).href
  );
  const stage = (await independentReopenings("publishing"))();
  const coverage = await publishedFlows({
    pr: stage.prior.pr,
    options: stage.options,
    run: stage.prior.run,
  });
  const f = await publishFixture("success", coverage);
  const record = stage.progress("publishing");
  const live = record.live;
  record.live = undefined;
  expect(await publish(f.writer)).toEqual(refused);
  expect(f.status.calls).toEqual([]);
  record.live = live;
  expect(await publish(f.writer)).toEqual({
    state: "published",
    kind: "passed",
    flows: "admin",
  });
  expect(f.status.posts).toHaveLength(1);
  expect(stage.writes).toEqual([]);
  expect(stage.mutations).toEqual([]);
}, 120000);

test("authority on both sides of the last status read is still required", async () => {
  const f = await publishFixture();
  const { status, writer, decisionsForStatus, lease } = f;
  for (const authorizeStatus of [
    ...[false, null, 1, "true", {}].map((value) => () => value),
    () => Promise.reject(new Error("decision unavailable")),
  ]) {
    expect(await publish({ ...writer, authorizeStatus })).toEqual(refused);
  }
  for (const lose of [
    "lease",
    "permission",
    "request",
    "head owner",
    "reviewer",
    "confirmed proof",
    "history",
  ]) {
    status.state.reads = 0;
    let allow = true;
    const savedLease = lease.run_id;
    const savedSelection = f.pr.body;
    const confirmation = f.started().stored;
    const live = confirmation.live;
    let approval = true;
    const check = (target: string, init: RequestInit) =>
      !approval && String(target).endsWith("/approvals")
        ? Response.json([])
        : writer.request(target, init);
    status.hooks.read = (index: number) => {
      if (
        index ===
        (["lease", "permission", "request", "reviewer"].includes(lose) ? 3 : 2)
      ) {
        if (lose === "lease") lease.run_id = "777888";
        if (lose === "permission") allow = false;
        if (lose === "request") f.pr.body = "## E2E flows\n- payments\n";
        if (lose === "reviewer") approval = false;
        if (lose === "head owner")
          f.owners.push({ ...structuredClone(f.pr), number: 419 });
        if (lose === "confirmed proof") confirmation.live = undefined;
        if (lose === "history") f.history.records[0].run.run_attempt = 2;
      }
    };
    decisionsForStatus.allow = () => allow;
    expect({
      lose,
      answer: await publish({ ...writer, request: check }),
    }).toEqual({ lose, answer: refused });
    expect(status.posts).toHaveLength(0);
    lease.run_id = savedLease;
    f.owners.splice(1);
    f.pr.body = savedSelection;
    f.history.records[0].run.run_attempt = 1;
    confirmation.live = live;
  }
}, 90000);

test("an uncertain upload gets one attempt even while the accepted status remains invisible", async () => {
  const f = await publishFixture("failure");
  const {
    writer,
    status: { posts, hooks, intents },
  } = f;
  hooks.post = () => {
    throw new Error("lost reply");
  };
  expect(await publish(writer)).toEqual(refused);
  expect(posts).toHaveLength(1);
  hooks.post = undefined;
  expect(await publish(writer)).toEqual(refused);
  expect(posts).toHaveLength(1);
  expect(intents()).toHaveLength(1);
  f.pr.body = "## E2E flows\n- all\n";
  expect(await publish(writer)).toEqual(refused);
  expect(intents()).toHaveLength(1);
  expect(posts).toHaveLength(1);
}, 90000);

test("a new controller cannot retry an invisible write, even after the decision changes", async () => {
  const first = await publishFixture();
  first.status.hooks.post = () => {
    throw new Error("status accepted but not visible");
  };
  expect(await publish(first.writer)).toEqual(refused);
  expect(first.status.posts).toHaveLength(1);
  const later = attachStatusPublisher(first, {
    ...first.activeController,
    id: first.activeController.id + 1,
  });
  expect(await publish(later.writer)).toEqual(refused);
  expect(later.status.decisions).toBeEmpty();
  expect(later.status.intents()).toHaveLength(1);
  expect(later.status.posts).toBeEmpty();
}, 90000);

test("a changed GitHub history during journal upload blocks the protected send", async () => {
  const f = await publishFixture();
  const { status } = await import(
    new URL(
      "../../../../.github/actions/workspace-backend-preview/preview-commit-status.test-utils.mjs",
      import.meta.url
    ).href
  );
  f.status.hooks.stored = () => {
    f.status.state.statuses = [status(62, "2026-12-01T10:01:00Z")];
  };
  expect(await publish(f.writer)).toEqual(refused);
  expect(f.status.intents()).toHaveLength(1);
  expect(f.status.posts).toBeEmpty();
  f.status.state.statuses = [];
  f.status.hooks.stored = undefined;
  expect(await publish(f.writer)).toEqual(refused);
  expect(f.status.intents()).toHaveLength(1);
  expect(f.status.posts).toBeEmpty();
}, 90000);

test("a late journal change prevents a successful result after GitHub accepts the status", async () => {
  const f = await publishFixture();
  f.status.hooks.post = () => {
    const key = f.status.intents()[0].url.searchParams.get("name");
    f.journalStore.write(key, f.journalStore.at(key).live.bytes);
  };
  expect(await publish(f.writer)).toEqual(refused);
  expect(f.status.posts).toHaveLength(1);
  expect(f.status.intents()).toHaveLength(1);
}, 60000);

test("losing the lease after posting cannot claim a confirmed status", async () => {
  const f = await publishFixture("failure");
  f.status.hooks.post = () => {
    f.lease.run_id = "987654";
  };
  expect(await publish(f.writer)).toEqual(refused);
  expect(f.status.posts).toHaveLength(1);
  expect(f.status.intents()).toHaveLength(1);
}, 60000);

for (const failure of [
  "lost reply",
  "replaced intent",
  "soft-deleted intent",
  "lost approval",
  "shared head",
  "changed demand",
]) {
  test(`a consumed intent refuses publication after ${failure}`, async () => {
    const f = await publishFixture("label");
    const {
      writer,
      status: { hooks, intents, posts },
    } = f;
    const body = f.pr.body;
    hooks.stored = (key: string) => {
      const row = f.journalStore.at(key);
      if (failure === "lost reply") throw new Error("upload result unknown");
      if (failure === "replaced intent")
        f.journalStore.write(key, row.live.bytes);
      if (failure === "soft-deleted intent") {
        row.softDeleted.push({ generation: row.live.generation });
        row.live = undefined;
      }
      if (failure === "lost approval") f.decisionsForStatus.allow = () => false;
      if (failure === "shared head")
        f.owners.push({ ...structuredClone(f.pr), number: 419 });
      if (failure === "changed demand")
        f.pr.body = "## E2E flows\n- payments\n";
    };
    expect(await publish(writer)).toEqual(refused);
    expect(intents()).toHaveLength(1);
    expect(posts).toBeEmpty();
    f.pr.body = body;
    f.owners.splice(1);
    f.decisionsForStatus.allow = () => true;
    hooks.stored = undefined;
    expect(await publish(writer)).toEqual(refused);
    expect(intents()).toHaveLength(1);
    expect(posts).toBeEmpty();
  }, 90000);
}

test("a failed check is confined to the requested failed flows despite a wider selection", async () => {
  const f = await publishFixture("failure");
  f.pr.body = "## E2E flows\n- all\n";
  expect(await publish(f.writer)).toEqual({
    state: "published",
    kind: "failed",
    flows: "admin",
  });
  expect(f.status.decisions[0].requested_flows).toBe("all");
  expect(f.status.posts).toHaveLength(1);
}, 60000);

test("an edit needs only the new flows, with both confirmed runs contributing to the verdict", async () => {
  const first = await publishFixture();
  first.pr.body = "## E2E flows\n- admin\n- payments\n";
  expect(await publish(first.writer)).toEqual({
    state: "missing",
    flows: "payments",
  });
  first.sample.run.candidate.run = first.activeController;
  const second = await publishFixture(
    "success",
    { ...first, input: first.writer },
    first.journalStore
  );
  const [earlier, later] = second.history.records;
  expect(Date.parse(later.run.run_started_at)).toBeGreaterThan(
    Date.parse(earlier.run.updated_at)
  );
  expect(
    second.posts.map(
      ({ inputs }: { inputs: { flows: string } }) => inputs.flows
    )
  ).toEqual(["payments"]);
  expect(second.started(1).entry.e2e_run_id).not.toEqual(
    second.started(0).entry.e2e_run_id
  );
  expect(await publish(second.writer)).toEqual({
    state: "published",
    kind: "passed",
    flows: "payments,admin",
  });
  expect(second.status.posts[0].body.description).toBe(
    "Protected preview E2E passed [flows: payments,admin]"
  );
  const prior = second.started().stored;
  const live = prior.live;
  prior.live = undefined;
  expect(await publish(second.writer)).toEqual(refused);
  prior.live = live;
  first.controller.conclusion = "cancelled";
  expect(await publish(second.writer)).toEqual(refused);
  expect(second.status.posts).toHaveLength(1);
}, 90000);

test("a confirmed preview clears its label request and waiting status without clearing a real failure", async () => {
  const { status } = await import(
    new URL(
      "../../../../.github/actions/workspace-backend-preview/preview-commit-status.test-utils.mjs",
      import.meta.url
    ).href
  );
  const waiting = status(51, "2026-12-01T10:00:00Z", {
    state: "pending",
    description: "Waiting for Vercel preview to resolve E2E",
  });
  const label = status(50, "2026-12-01T09:00:00Z", {
    state: "failure",
    description:
      "workspace-preview label requests a preview; deploy its Workspace preview or remove the label",
  });
  const failure = status(48, "2026-12-01T07:00:00Z", {
    state: "failure",
    description: "Protected preview E2E failed [flows: admin]",
  });
  for (const placeholder of [label, waiting]) {
    const f = await publishFixture("label");
    f.status.state.statuses = [placeholder, failure];
    expect(await publish(f.writer)).toEqual(refused);
    f.status.state.statuses = [placeholder];
    expect(await publish(f.writer)).toEqual({
      state: "published",
      kind: "skipped-none",
      flows: "none",
    });
    expect(f.status.posts).toHaveLength(1);
    expect(f.posts).toHaveLength(0);
  }
}, 60000);
