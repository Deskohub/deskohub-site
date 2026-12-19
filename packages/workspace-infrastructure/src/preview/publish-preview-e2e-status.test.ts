import { expect, test } from "bun:test";

const { publishFixture, changeOtherApproval } = await import(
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
    expect(await publish(writer)).toEqual({ state: "unchanged", kind, flows });
    expect(posts).toHaveLength(1);
  }, 90000);
}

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
  test("a restored ledger row cannot cover " +
    interruption +
    " approval history", async () => {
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

test("an uncertain upload gets one attempt and no success on failed readback", async () => {
  const f = await publishFixture("failure");
  const {
    writer,
    status: { posts, hooks },
  } = f;
  hooks.post = () => {
    throw new Error("lost reply");
  };
  expect(await publish(writer)).toEqual(refused);
  expect(posts).toHaveLength(1);
  hooks.post = () => {
    f.lease.run_id = "987654";
  };
  expect(await publish(writer)).toEqual(refused);
  expect(posts).toHaveLength(2);
}, 60000);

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
  const f = await publishFixture("label");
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
    f.status.state.statuses = [placeholder, failure];
    expect(await publish(f.writer)).toEqual(refused);
    f.status.state.statuses = [placeholder];
    expect(await publish(f.writer)).toEqual({
      state: "published",
      kind: "skipped-none",
      flows: "none",
    });
  }
  expect(f.status.posts).toHaveLength(2);
  expect(f.posts).toHaveLength(0);
}, 60000);
