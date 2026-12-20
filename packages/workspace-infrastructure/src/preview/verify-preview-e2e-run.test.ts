import { expect, test } from "bun:test";

const { activeRun, activeFromDispatch } = await import(
  new URL("./verify-preview-e2e-run.test-utils.mjs", import.meta.url).href
);
const { verifyPreviewE2ERun: verify } = await import(
  new URL("./verify-preview-e2e-run.mjs", import.meta.url).href
);

const refused = { state: "unknown", reason: "run-unverified" };

test("only the confirmed run under its own lease can verify this selection before and after the test job", async () => {
  const f = await activeRun();
  const {
    verify: input,
    expected,
    run,
    sample,
    lease,
    journal,
    starts,
    posts,
  } = f;
  const probes = sample.probes.length;
  expect(await verify(input)).toEqual(expected());
  expect(await verify(input)).toEqual(expected());
  expect(sample.probes.length).toBeGreaterThan(probes + 1);
  const earlier = expected();
  run.run_attempt++;
  input.env.GITHUB_RUN_ATTEMPT = String(run.run_attempt);
  expect(await verify(input)).toEqual(refused);
  lease.run_attempt = input.env.GITHUB_RUN_ATTEMPT;
  expect(await verify(input)).toEqual(expected());
  expect(expected().proof).not.toBe(earlier.proof);
  expect(journal.uploads()).toHaveLength(1);
  expect(starts.uploads()).toHaveLength(1);
  expect(posts).toHaveLength(1);
}, 60000);

test("neither a matching title nor a self-issued retry replaces the original records and reviewer", async () => {
  const f = await activeRun();
  const { verify: input, started, record, lease, run, sample, controller } = f;
  const rejected = async () => expect(await verify(input)).toEqual(refused);
  const probes = sample.probes.length;
  for (const change of [started(), record()]) {
    const { stored } = change;
    const original = stored.live;
    stored.live = undefined;
    await rejected();
    stored.live = { ...original, generation: "9765" };
    stored.noncurrent.push(original);
    await rejected();
    stored.noncurrent.pop();
    stored.live = original;
  }
  const request = record().stored;
  const pin = request.live.generation;
  request.live.generation = "9784";
  await rejected();
  request.live.generation = pin;
  const { stored, entry } = started();
  const bytes = stored.live.bytes;
  for (const field of ["intent_digest", "history_digest", "generation"]) {
    stored.live.bytes = new TextEncoder().encode(
      JSON.stringify({ ...entry, [field]: "f".repeat(64) })
    );
    await rejected();
  }
  stored.live.bytes = bytes;
  for (const conclusion of [
    "failure",
    "skipped",
    "cancelled",
    "neutral",
    null,
  ]) {
    controller.conclusion = conclusion;
    controller.status = conclusion ? "completed" : "in_progress";
    await rejected();
  }
  controller.conclusion = "success";
  controller.status = "completed";
  controller.run_attempt = 2;
  await rejected();
  controller.run_attempt = 1;
  lease.run_id = String(controller.id);
  await rejected();
  lease.run_id = String(run.id);
  lease.preview_branch = "pr/sibling";
  await rejected();
  lease.preview_branch = f.pr.head.ref;
  sample.hooks.read = (url: URL) =>
    url.pathname.endsWith("/approvals") ? Response.json([]) : undefined;
  await rejected();
  sample.hooks.read = undefined;
  expect(sample.probes.length).toBe(probes);
  expect(await verify(input)).toEqual(f.expected());
}, 60000);

test("the current main run, isolated readers and submitted request must agree before discovery", async () => {
  const f = await activeRun();
  const { verify: input, sample } = f;
  let reads = 0;
  const request = async () => {
    reads++;
    throw new Error("never reached");
  };
  for (const key of [
    "changeAccessToken",
    "progressAccessToken",
    "sandboxAccessToken",
    "approvalAccessToken",
  ]) {
    expect(
      await verify({ ...input, request, dispatchJournalToken: input[key] })
    ).toEqual(refused);
  }
  for (const key of ["GH_TOKEN", "NEON_API_KEY", "VERCEL_CLIENT_SECRET"]) {
    expect(
      await verify({
        ...input,
        request,
        dispatchJournalToken: input.credentials[key],
      })
    ).toEqual(refused);
  }
  for (const change of [
    {
      env: {
        ...input.env,
        GITHUB_WORKFLOW_REF: sample.run.options.env.GITHUB_WORKFLOW_REF,
      },
    },
    { env: { ...input.env, WORKSPACE_PREVIEW_MODE: "" } },
    { env: { ...input.env, GITHUB_EVENT_NAME: "pull_request" } },
    { env: { ...input.env, GITHUB_REF_PROTECTED: "false" } },
    { env: { ...input.env, GITHUB_RUN_ATTEMPT: "02" } },
    { env: { ...input.env, GITHUB_RUN_ID: "100abc" } },
    { inputs: { ...input.inputs, preview_target: "c".repeat(64) } },
    { inputs: { ...input.inputs, preview_pr: "2" } },
    { inputs: { ...input.inputs, preview_history: "bad" } },
    { inputs: { ...input.inputs, preview_generation: "2".repeat(64) } },
    { inputs: { ...input.inputs, preview_intent: 1234 } },
    { inputs: { ...input.inputs, flows: "none" } },
    { inputs: { ...input.inputs, other: "value" } },
    { inputs: Object.create(input.inputs) },
    { workflowId: input.e2eWorkflowId },
    { e2eWorkflowId: undefined },
    { direct: "not-redacted" },
    { pooled: "not-redacted" },
    { connectCoordinator: null },
    { readPr: null },
    { credentials: null },
    { sendFrontend: undefined },
  ])
    expect(await verify({ ...input, request, ...change })).toEqual(refused);
  expect(reads).toBe(0);
  expect(await verify({ ...input, request: undefined })).toEqual(refused);
  for (const fields of [
    { preview_intent: "12345" },
    { preview_history: "c".repeat(64) },
    { url: "https://other.vercel.app" },
  ]) {
    expect(
      await verify({ ...input, inputs: { ...input.inputs, ...fields } })
    ).toEqual(refused);
  }
  expect(await verify({ ...input, workflowId: "11" })).toEqual(refused);
  expect(await verify(input)).toEqual(f.expected());
}, 60000);

test("only missing flows run and no new matching run may enter after the recorded request", async () => {
  const { dispatchFixture, completeConfirmedRun, waitNextSecond } =
    await import(
      new URL("./dispatch-preview-e2e.test-utils.mjs", import.meta.url).href
    );
  const prior = await dispatchFixture();
  const previous = await completeConfirmedRun(prior);
  const old = prior.history.records[0];
  prior.pr.body = "## E2E flows\n- admin\n- payments\n";
  await waitNextSecond(previous.run.updated_at);
  const f = await activeFromDispatch(prior);
  const { verify: input, history, pr, owners, run, sample } = f;
  expect(await verify(input)).toEqual(f.expected());
  expect(f.expected().flows).toBe("payments");
  const probes = sample.probes.length;
  const refusedNow = async () => expect(await verify(input)).toEqual(refused);
  const original = pr.body;
  pr.body = "## E2E flows\n- payments\n";
  await refusedNow();
  pr.body = "## E2E flows\n- none\n";
  pr.labels = [{ name: "workspace-preview" }];
  await refusedNow();
  pr.body = original;
  owners.push({ ...structuredClone(pr), number: 7, draft: true });
  await refusedNow();
  owners.pop();
  const removed = history.records.shift();
  await refusedNow();
  history.records.unshift(removed);
  expect(removed).toEqual(old);
  const created = run.created_at;
  run.created_at = old.run.created_at;
  await refusedNow();
  run.created_at = created;
  history.make({ flows: "payments", state: "running", id: 103 });
  await refusedNow();
  history.records.pop();
  history.make({ flows: "payments", revision: "5".repeat(40), id: 104 });
  await refusedNow();
  history.records.pop();
  // A selected subset still depends on the earlier authorized start.
  for (const { stored } of [prior.started(), prior.record()]) {
    const live = stored.live;
    stored.live = undefined;
    await refusedNow();
    stored.live = live;
  }
  previous.controller.conclusion = "failure";
  await refusedNow();
  previous.controller.conclusion = "success";
  const originalAttempt = structuredClone(old.run);
  old.run.run_attempt++;
  old.run.status = "in_progress";
  old.run.conclusion = null;
  await refusedNow();
  Object.assign(old.run, originalAttempt);
  expect(sample.probes.length).toBe(probes);
  expect(await verify(input)).toEqual(f.expected());
}, 60000);

test("even after the exact frontend answers, a change to the trusted evidence denies the proof", async () => {
  const f = await activeRun();
  const {
    verify: input,
    controller,
    lease,
    sample,
    started,
    branch,
    pr,
    owners,
    run,
  } = f;
  const { stored } = started();
  const original = stored.live;
  const receipt = sample.run.candidate.entry;
  const head = pr.head.sha;
  const start = run.run_attempt;
  const changes = [
    () => {
      lease.run_id = "999";
      return () => {
        lease.run_id = String(run.id);
      };
    },
    () => {
      controller.conclusion = "failure";
      return () => {
        controller.conclusion = "success";
      };
    },
    () => {
      stored.live = undefined;
      return () => {
        stored.live = original;
      };
    },
    () => {
      const sha = branch.commit.sha;
      branch.commit.sha = "e".repeat(40);
      return () => {
        branch.commit.sha = sha;
      };
    },
    () => {
      run.run_attempt++;
      return () => {
        run.run_attempt = start;
      };
    },
    () => {
      const generation = receipt.generation;
      receipt.generation = "88991";
      return () => {
        receipt.generation = generation;
      };
    },
    () => {
      pr.head.sha = "c".repeat(40);
      return () => {
        pr.head.sha = head;
      };
    },
    () => {
      owners.push({ ...structuredClone(pr), number: 2 });
      return () => {
        owners.pop();
      };
    },
    () => {
      sample.hooks.read = (url: URL) =>
        url.pathname.endsWith("/approvals") ? Response.json([]) : undefined;
      return () => {
        sample.hooks.read = undefined;
      };
    },
  ];
  for (const change of changes) {
    let restore: (() => void) | undefined;
    sample.hooks.probe = () => {
      restore = change();
    };
    expect(await verify(input)).toEqual(refused);
    expect(restore).toBeFunction();
    restore?.();
  }
  sample.hooks.probe = undefined;
  expect(await verify(input)).toEqual(f.expected());
}, 60000);

test("the run uses both approved connection forms, the live probe and no caller receipt", async () => {
  const { connectionsFor } = await import(
    new URL("./verify-preview-migration.test-utils.mjs", import.meta.url).href
  );
  const f = await activeRun();
  const { verify: input, sample } = f;
  const spoof = {
    ...input,
    proof: f.expected(),
    approval: f.record().entry,
    requested: f.record().entry,
  };
  const probes = sample.probes.length;
  for (const fields of [
    { direct: input.pooled },
    { pooled: input.direct },
    connectionsFor(2),
    {
      readPr: () => {
        throw new Error("cannot read live state");
      },
    },
    { credentials: { ...input.credentials, GH_TOKEN: "" } },
  ]) {
    expect(await verify({ ...spoof, ...fields })).toEqual(refused);
  }
  expect(sample.probes.length).toBe(probes);
  expect(
    await verify({
      ...spoof,
      sendFrontend: async () => new Response(null, { status: 204 }),
    })
  ).toEqual(refused);
  expect(
    await verify({
      ...spoof,
      sendFrontend: async () => {
        throw new Error("without proof");
      },
    })
  ).toEqual(refused);
  const own = structuredClone(input.inputs);
  const env = structuredClone(input.env);
  const checking = verify({ ...input, env, inputs: own });
  env.GITHUB_RUN_ID = "20001";
  own.preview_history = "0".repeat(64);
  expect(await checking).toEqual(f.expected());
}, 60000);

test("the approved update keeps its own proof and fails if a prior publication disappears", async () => {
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
    run: stage.prior.run,
  });
  const f = await activeRun(coverage);
  expect(await verify(f.verify)).toEqual(f.expected());
  const record = stage.progress("publishing");
  const live = record.live;
  record.live = undefined;
  expect(await verify(f.verify)).toEqual(refused);
  record.live = live;
  expect(await verify(f.verify)).toEqual(f.expected());
  expect(stage.writes).toEqual([]);
  expect(stage.mutations).toEqual([]);
}, 120000);

test("two callers on one head cannot exchange evidence or earn a shared commit status", async () => {
  const { publishedFlows } = await import(
    new URL("./plan-preview-e2e.test-utils.mjs", import.meta.url).href
  );
  const { migrationFixture } = await import(
    new URL("./verify-preview-migration.test-utils.mjs", import.meta.url).href
  );
  const first = await migrationFixture().start(1);
  const second = await migrationFixture().start(2);
  const [a, b] = await Promise.all(
    [first, second].map(async (sample) =>
      activeRun(await publishedFlows(sample))
    )
  );
  expect(a.target.head_sha).toBe(b.target.head_sha);
  expect(a.target.generation).not.toBe(b.target.generation);
  expect(a.expected().proof).not.toBe(b.expected().proof);
  expect(await Promise.all([verify(a.verify), verify(b.verify)])).toEqual([
    a.expected(),
    b.expected(),
  ]);
  for (const [own, other] of [
    [a, b],
    [b, a],
  ]) {
    for (const change of [
      { inputs: other.verify.inputs },
      { request: other.verify.request },
      { readPr: other.verify.readPr },
      { sendFrontend: other.verify.sendFrontend },
      { connectCoordinator: other.verify.connectCoordinator },
      { direct: other.verify.direct, pooled: other.verify.pooled },
    ])
      expect(await verify({ ...own.verify, ...change })).toEqual(refused);
    own.owners.push(other.pr);
    expect(await verify(own.verify)).toEqual(refused);
    own.owners.pop();
    expect(await verify(other.verify)).toEqual(other.expected());
  }
}, 90000);

test("the observed GitHub run must already exist when its controller confirms the start", async () => {
  const f = await activeRun();
  const { run, started, verify: input } = f;
  const stamp = Date.parse(started().entry.observed_at);
  const old = Date.now;
  try {
    Date.now = () => stamp + 6000;
    const when = new Date(stamp + 3000).toISOString().slice(0, 19) + "Z";
    run.created_at = run.run_started_at = run.updated_at = when;
    expect(await verify(input)).toEqual(refused);
    run.created_at = new Date(stamp).toISOString().slice(0, 19) + "Z";
    expect(await verify(input)).toEqual(f.expected());
  } finally {
    Date.now = old;
  }
}, 60000);

test("reusing any reader bearer as a Vercel secret must fail before discovery", async () => {
  const { verify: input } = await activeRun();
  let requests = 0;
  const request = async () => {
    requests++;
    throw new Error("never reached");
  };
  for (const name of [
    "approvalAccessToken",
    "changeAccessToken",
    "sandboxAccessToken",
    "progressAccessToken",
  ]) {
    expect(
      await verify({
        ...input,
        request,
        credentials: {
          ...input.credentials,
          VERCEL_CLIENT_SECRET: input[name],
        },
      })
    ).toEqual(refused);
  }
  expect(requests).toBe(0);
}, 60000);
