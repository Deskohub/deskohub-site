import { expect, test } from "bun:test";

const { verifyPreviewMigration } = await import(
  new URL("./verify-preview-migration.mjs", import.meta.url).href
);
const { connectionsFor, migrationFixture } = await import(
  new URL("./verify-preview-migration.test-utils.mjs", import.meta.url).href
);
const { independentReopenings } = await import(
  new URL("./reopen-updated-preview.test-utils.mjs", import.meta.url).href
);

const refused = { state: "unknown", reason: "migration-unverified" };
test("the verified direct and pooled writers of two PRs at the same commit stay separate", async () => {
  const { start, mock, suite } = migrationFixture();
  const a = await start(1);
  const b = await start(2);
  const before = mock.writes.length;
  const [first, second] = await Promise.all(
    [a, b].map(({ options }) => verifyPreviewMigration(options))
  );
  for (const [index, result] of [first, second].entries()) {
    expect(result).toEqual({
      state: "verified",
      pr_number: index + 1,
      head_sha: "a".repeat(40),
      deployment_id: suite.approvals[index].vercel_deployment_id,
      generation: expect.stringMatching(/^[0-9a-f]{64}$/),
      flows: "admin",
      run_e2e: true,
    });
  }
  expect(first.generation).not.toBe(second.generation);
  expect(a.probes).toEqual(["GET"]);
  expect(b.probes).toEqual(["GET"]);
  for (const wrong of [
    connectionsFor(2),
    { direct: b.options.direct },
    { pooled: b.options.pooled },
  ]) {
    expect(await verifyPreviewMigration({ ...a.options, ...wrong })).toEqual(
      refused
    );
  }
  expect(a.probes).toEqual(["GET"]);
  expect(mock.writes).toHaveLength(before);
}, 60000);

test("a new published generation needs its own complete handoff, current frontend and original writer", async () => {
  const ready = await independentReopenings("publishing");
  const stage = ready();
  const { options, prior } = stage;
  const input = { ...options, ...connectionsFor(1) };
  const result = await verifyPreviewMigration(input);
  expect(result).toEqual({
    state: "verified",
    pr_number: 1,
    head_sha: prior.desired.version.head_sha,
    deployment_id: stage.sample.evidence.next.bindings.rollout.deployment_id,
    generation: expect.stringMatching(/^[0-9a-f]{64}$/),
    flows: "admin",
    run_e2e: true,
  });
  expect(stage.writes).toEqual([]);
  expect(stage.mutations).toEqual([]);
  expect(
    await verifyPreviewMigration({ ...input, ...connectionsFor(2) })
  ).toEqual(refused);
  stage.now.probe = (
    url: string,
    init: RequestInit,
    frontend: typeof stage
  ) => {
    stage.progress("publishing").live = undefined;
    return frontend.sendFrontend(url, init);
  };
  expect(await verifyPreviewMigration(input)).toEqual(refused);
  expect(stage.probes).toHaveLength(2);
  expect(await verifyPreviewMigration(input)).toEqual(refused);
  expect(stage.probes).toHaveLength(2);
}, 120000);

test("the live request alone selects E2E and the label alone requests only the preview", async () => {
  const { start } = migrationFixture();
  const { options, pr, steps, probes } = await start(1);
  pr.body = "## E2E flows\n- none\n";
  expect(await verifyPreviewMigration(options)).toEqual({
    state: "skipped",
    reason: "no-demand",
  });
  expect(
    await verifyPreviewMigration({
      env: options.env,
      readPr: options.readPr,
    })
  ).toEqual({ state: "skipped", reason: "no-demand" });
  const invalid = [
    "",
    "## E2E flows\n- none\n- admin\n",
    "## E2E flows\n- unknown\n",
  ];
  for (const body of invalid) {
    pr.body = body;
    expect(await verifyPreviewMigration(options)).toEqual(refused);
  }
  expect(steps).toHaveLength(0);
  pr.body = "## E2E flows\n- none\n";
  pr.labels = [{ name: "workspace-preview" }];
  const preview = await verifyPreviewMigration(options);
  expect(preview).toMatchObject({
    state: "verified",
    flows: "none",
    run_e2e: false,
  });
  pr.body = "## E2E flows\n- all\n";
  expect(await verifyPreviewMigration(options)).toEqual({
    ...preview,
    flows: "all",
    run_e2e: true,
  });
  expect(probes).toEqual(["GET", "GET"]);
}, 30000);

test("missing or reused credentials and an unprotected run never reach a frontend", async () => {
  const { start } = migrationFixture();
  const { options, steps, probes } = await start(1);
  const tokens = [
    "sandboxAccessToken",
    "approvalAccessToken",
    "changeAccessToken",
    "progressAccessToken",
  ];
  for (const key of tokens) {
    for (const substitute of [
      undefined,
      ...tokens.filter((other) => key !== other).map((other) => options[other]),
    ]) {
      expect(
        await verifyPreviewMigration({ ...options, [key]: substitute })
      ).toEqual(refused);
    }
  }
  for (const overrides of [
    { request: undefined },
    { readPr: undefined },
    { connectCoordinator: undefined },
    { sendFrontend: undefined },
    { direct: undefined },
    { pooled: "unprotected" },
    { env: { ...options.env, GITHUB_RUN_ATTEMPT: "2" } },
    { env: { ...options.env, GITHUB_REF: "refs/heads/another" } },
    { env: { ...options.env, HEAD_SHA: "b".repeat(40) } },
    {
      get env() {
        throw new Error("never expose the input");
      },
    },
  ]) {
    const altered = Object.assign({}, options);
    Object.defineProperties(
      altered,
      Object.getOwnPropertyDescriptors(overrides)
    );
    expect(await verifyPreviewMigration(altered)).toEqual(refused);
  }
  expect(steps).toHaveLength(0);
  expect(probes).toHaveLength(0);
}, 30000);

test("a successful probe cannot hide a change to the PR, approval, lease, build, queues or rollout histories", async () => {
  const { start, suite, journals } = migrationFixture();
  const { options, pr, run, hooks, probes } = await start(1);
  const {
    environment_id: id,
    version: { head_sha: sha },
  } = run.desired;
  const row = suite.approvals[0];
  const change = journals.at(`preview-changes/v1/${id}/${sha}.json`);
  const progress = journals.at(
    `preview-rollouts/v1/${id}/${sha}/publishing.json`
  );
  const attempt = async (change: () => void) => {
    const count = probes.length;
    hooks.probe = () => {
      change();
      return undefined;
    };
    expect(await verifyPreviewMigration(options)).toEqual(refused);
    expect(probes).toHaveLength(count + 1);
  };
  await attempt(() => {
    pr.body = "## E2E flows\n- all\n";
  });
  pr.body = "## E2E flows\n- admin\n";
  await attempt(() => {
    pr.head.sha = "b".repeat(40);
  });
  pr.head.sha = sha;
  await attempt(() => {
    run.lease.acquired = false;
  });
  run.lease.acquired = true;
  const before = run.candidate.entry.generation;
  await attempt(() => {
    run.candidate.entry.generation = "88991";
  });
  run.candidate.entry.generation = before;
  await attempt(() => {
    suite.approvals.length = 0;
  });
  suite.approvals.push(row);
  await attempt(() => {
    hooks.read = (url: URL) =>
      url.pathname.endsWith("/tasks")
        ? Response.json({ tasks: [{}] })
        : undefined;
  });
  delete hooks.read;
  await attempt(() => {
    change.softDeleted.push("5621");
  });
  change.softDeleted.length = 0;
  await attempt(() => {
    progress.softDeleted.push("5622");
  });
  progress.softDeleted.length = 0;
  hooks.probe = () => new Response(null, { status: 503 });
  expect(await verifyPreviewMigration(options)).toEqual(refused);
  hooks.probe = () => {
    throw new Error("untrusted response");
  };
  expect(await verifyPreviewMigration(options)).toEqual(refused);
}, 60000);

test("every initial dependency must remain verified and no operator can supply a replacement proof", async () => {
  const { start, mock } = migrationFixture();
  const { run, options, hooks, probes } = await start(1);
  const writes = mock.writes.length;
  for (const suffix of [
    "/approvals",
    "/versions/1",
    "/services",
    "/revisions",
    "/dockerImages",
    "/tags",
    "/endpoints",
    "/branches",
  ]) {
    let checked = false;
    hooks.read = (url: URL) => {
      if (url.pathname.endsWith(suffix)) {
        checked = true;
        return new Response(null, { status: 403 });
      }
    };
    expect(
      await verifyPreviewMigration({
        ...options,
        approval: true,
        observed: true,
        generation: "e".repeat(64),
        checkReview: () => true,
      })
    ).toEqual(refused);
    expect(checked).toBe(true);
  }
  expect(probes).toEqual([]);
  delete hooks.read;
  const before = mock.storage.objects.size;
  hooks.probe = () => {
    mock.storage.objects.set(`${run.prefix}unexpected.json`, {
      generation: "77",
      text: "{}",
    });
  };
  expect(await verifyPreviewMigration(options)).toEqual(refused);
  expect(probes).toEqual(["GET"]);
  expect(mock.writes).toHaveLength(writes);
  expect(mock.storage.objects.size).toBe(before + 1);
}, 30000);
