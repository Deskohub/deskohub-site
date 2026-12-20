import { expect, test } from "bun:test";

const { timedRecordWorld } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/drain-receipt.test-utils.mjs",
    import.meta.url
  ).href
);
const { evidenceDigest } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs",
    import.meta.url
  ).href
);
const { inspectRequestedMigration, migrateRequestedPreview } = await import(
  new URL("./migrate-requested-preview.mjs", import.meta.url).href
);
const { freshMigration, migrationRequest } = await import(
  new URL("./migrate-requested-preview.test-utils.mjs", import.meta.url).href
);
const { connectionsFor, migrationFixture } = await import(
  new URL("./verify-preview-migration.test-utils.mjs", import.meta.url).href
);

const unverified = { state: "unknown", reason: "migration-unverified" };
const message = "private synthetic cause";
const lost = () => {
  throw new Error(message);
};

test("a reviewed migration pins the published writer, build, approval, plan and initial schema", async () => {
  const {
    options,
    plan,
    run,
    hooks,
    writer,
    entry,
    object,
    uploads,
    applied,
    decisions,
  } = await freshMigration();
  const { desired } = run;
  let spent: (() => Promise<boolean>) | undefined;
  hooks.afterApply = (answer: typeof plan, again: () => Promise<boolean>) => {
    spent = again;
    return answer;
  };
  expect(await inspectRequestedMigration(options)).toEqual(unverified);
  expect(decisions).toEqual([]);
  const result = await migrateRequestedPreview(options);
  expect(result).toEqual({
    state: "migrated",
    pr_number: 1,
    head_sha: desired.version.head_sha,
    generation: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
  expect(uploads).toEqual(["intent", "confirmed"]);
  expect(applied).toHaveLength(1);
  expect(await spent?.()).toBe(false);
  expect(writer.schema).toBe(plan.after_digest);
  const requested = entry("intent");
  const confirmed = entry("confirmed");
  expect({ ...requested }).toMatchObject({
    schema: "workspace-preview-migration/v1",
    environment_id: desired.environment_id,
    pr_number: "1",
    head_sha: result.head_sha,
    approval_generation: expect.stringMatching(/^[1-9][0-9]*$/),
    build_generation: run.candidate.entry.generation,
    plan_digest: plan.plan_digest,
    before_digest: plan.before_digest,
    writer_endpoint: expect.stringMatching(/^[0-9a-f]{64}$/),
    run_attempt: "1",
    workflow_id: options.workflowId,
    run_id: options.env.GITHUB_RUN_ID,
    controller_sha: options.env.GITHUB_WORKFLOW_SHA,
  });
  expect(confirmed).toEqual({
    ...requested,
    observed_at: confirmed.observed_at,
    intent_generation: object("intent").live.generation,
    intent_digest: evidenceDigest(requested),
    after_digest: plan.after_digest,
  });
  expect(Date.parse(confirmed.observed_at)).toBeGreaterThanOrEqual(
    Date.parse(requested.observed_at)
  );
  const permission = applied[0];
  expect({ ...permission }).toMatchObject({
    ...plan,
    writer_endpoint: requested.writer_endpoint,
    generation: result.generation,
    environment_id: desired.environment_id,
  });
  expect(decisions.length).toBeGreaterThan(1);
  expect(decisions.every((v: typeof permission) => v === permission)).toBe(
    true
  );
  expect(
    JSON.stringify({ requested, confirmed, permission, result })
  ).not.toMatch(
    /postgres:|postgresql:|neon\.tech|Bearer |private synthetic|synthetic-|https?:|example@/
  );
  expect(await inspectRequestedMigration(options)).toEqual({
    ...result,
    state: "confirmed",
  });
  expect(await migrateRequestedPreview(options)).toEqual(unverified);
  expect(applied).toHaveLength(1);
  expect(uploads).toEqual(["intent", "confirmed"]);
}, 30000);

test("two same-head writers never share a decision or a schema", async () => {
  const records = timedRecordWorld();
  const shared = migrationFixture();
  const a = await shared.start(1);
  const b = await shared.start(2);
  const first = migrationRequest(a.options, a.run.desired, records);
  const second = migrationRequest(b.options, b.run.desired, records);
  const swapped = [
    { ...first.options, ...connectionsFor(2) },
    { ...second.options, direct: a.options.direct },
  ];
  for (const input of swapped)
    expect(await migrateRequestedPreview(input)).toEqual(unverified);
  expect(records.uploads()).toHaveLength(0);
  expect(first.decisions).toEqual([]);
  expect(second.decisions).toEqual([]);
  second.options.migration.plan.plan_digest = "e".repeat(64);
  const [one, two] = await Promise.all(
    [first, second].map((task) => migrateRequestedPreview(task.options))
  );
  expect(one).toMatchObject({ state: "migrated", pr_number: 1 });
  expect(two).toMatchObject({ state: "migrated", pr_number: 2 });
  expect(one.generation).not.toBe(two.generation);
  expect(first.entry("confirmed").writer_endpoint).not.toBe(
    second.entry("confirmed").writer_endpoint
  );
  expect(first.entry("intent").plan_digest).not.toBe(
    second.entry("intent").plan_digest
  );
  expect(records.uploads()).toHaveLength(4);
  expect(first.applied).toHaveLength(1);
  expect(second.applied).toHaveLength(1);
}, 30000);

test("a label alone still needs the schema but an unrequested PR never touches the writer", async () => {
  const { options, pr, reads, uploads, applied } = await freshMigration();
  pr.body = "## E2E flows\n- none\n";
  expect(await migrateRequestedPreview(options)).toEqual({
    state: "skipped",
    reason: "no-demand",
  });
  expect(reads).toEqual([]);
  expect(uploads).toEqual([]);
  pr.labels = [{ name: "workspace-preview" }];
  expect(await migrateRequestedPreview(options)).toMatchObject({
    state: "migrated",
  });
  expect(applied).toHaveLength(1);
}, 30000);

test("an inaccessible, stale or substituted schema and a denied migration cannot leave an intent", async () => {
  const { options, plan, writer, hooks, applied, uploads, decisions } =
    await freshMigration();
  const initial = writer.schema;
  writer.schema = "b".repeat(64);
  expect(await migrateRequestedPreview(options)).toEqual(unverified);
  writer.schema = initial;
  hooks.read = () => ({
    writer_endpoint: "f".repeat(64),
    schema_digest: plan.before_digest,
  });
  expect(await migrateRequestedPreview(options)).toEqual(unverified);
  hooks.read = lost;
  expect(await migrateRequestedPreview(options)).toEqual(unverified);
  expect(decisions).toHaveLength(0);
  delete hooks.read;
  for (const decision of [() => false, () => "true", lost]) {
    hooks.decision = decision;
    expect(await migrateRequestedPreview(options)).toEqual(unverified);
  }
  expect(decisions).toHaveLength(3);
  expect(applied).toEqual([]);
  expect(uploads).toEqual([]);
}, 30000);

test("strict data, separate access and an approved writer are mandatory", async () => {
  const { options, applied, uploads, decisions, probes } =
    await freshMigration();
  const { migration: valid } = options;
  const noPlan = { ...valid, plan: undefined };
  const changes: Record<string, string | boolean>[] = [
    { plan_digest: "A".repeat(64) },
    { plan_digest: "1".repeat(63) },
    { before_digest: "not a digest" },
    { after_digest: false },
    { sql: "synthetic" },
    { url: "synthetic" },
  ];
  let seen = 0;
  const getter = Object.defineProperty({ ...valid.plan }, "after_digest", {
    get() {
      seen++;
      return valid.plan.after_digest;
    },
  });
  for (const migration of [
    undefined,
    null,
    noPlan,
    { ...valid, readSchema: null },
    { ...valid, authorize: true },
    { ...valid, apply: undefined },
    { ...valid, plan: getter },
    { ...valid, phase: "confirmed" },
    {
      ...valid,
      plan: new Proxy(valid.plan, {
        ownKeys() {
          seen++;
          return [];
        },
      }),
    },
    ...changes.map((patch) => ({
      ...valid,
      plan: { ...valid.plan, ...patch },
    })),
  ]) {
    expect(await migrateRequestedPreview({ ...options, migration })).toEqual(
      unverified
    );
  }
  expect(seen).toBe(0);
  expect(probes).toEqual([]);
  for (const accessToken of [
    undefined,
    "",
    options.approvalAccessToken,
    options.sandboxAccessToken,
    options.changeAccessToken,
    options.progressAccessToken,
    options.receiptAccessToken,
    options.credentials.GH_TOKEN,
    options.credentials.NEON_API_KEY,
    options.credentials.VERCEL_CLIENT_SECRET,
  ]) {
    expect(
      await migrateRequestedPreview({
        ...options,
        migration: { ...valid, accessToken },
      })
    ).toEqual(unverified);
  }
  expect(uploads).toEqual([]);
  expect(applied).toEqual([]);
  expect(decisions).toEqual([]);
}, 60000);

for (const fault of [
  "lease",
  "build",
  "head",
  "demand",
  "schema",
  "history",
  "authorization",
  "late-authorization",
] as const) {
  test(`the writer refuses after the intent on ${fault}`, async () => {
    const { options, run, pr, hooks, writer, applied, object, uploads } =
      await freshMigration();
    let pending = false;
    let decisions = 0;
    hooks.atWriter = () => {
      pending = true;
      if (fault === "lease") run.lease.acquired = false;
      if (fault === "build") run.candidate.entry.generation = "73001";
      if (fault === "head") pr.head.sha = "b".repeat(40);
      if (fault === "demand") pr.body = "## E2E flows\n- all\n";
      if (fault === "schema") writer.schema = "e".repeat(64);
      if (fault === "history") object("intent").live.generation = "7";
    };
    hooks.decision = () => {
      if (!pending) return true;
      decisions++;
      return (
        fault !== "authorization" &&
        (fault !== "late-authorization" || decisions === 1)
      );
    };
    expect(await migrateRequestedPreview(options)).toEqual(unverified);
    expect(pending).toBe(true);
    if (fault === "late-authorization") expect(decisions).toBe(2);
    expect(uploads).toEqual(["intent"]);
    expect(applied).toEqual([]);
    expect(object("confirmed").live).toBeUndefined();
  }, 30000);
}

for (const fault of [
  "intent",
  "response",
  "change",
  "withdrawn",
  "completion",
  "missing-recheck",
  "writer",
  "plan",
  "before",
  "after",
] as const) {
  test("a migration cannot be replayed after an uncertain " +
    fault, async () => {
    const { options, applied, uploads, hooks, entry, writer, object, plan } =
      await freshMigration();
    hooks.afterUpload = (phase: string) => {
      if (
        (fault === "intent" && phase === "intent") ||
        (fault === "completion" && phase === "confirmed")
      )
        lost();
    };
    hooks.afterApply = (answer: Record<string, string>) => {
      if (fault === "response") lost();
      if (fault === "change") writer.schema = "8".repeat(64);
      if (fault === "withdrawn") hooks.decision = () => false;
      if (fault === "writer") answer.writer_endpoint = "8".repeat(64);
      if (fault === "plan") answer.plan_digest = "8".repeat(64);
      if (fault === "before") answer.before_digest = "8".repeat(64);
      if (fault === "after") answer.after_digest = "8".repeat(64);
      return answer;
    };
    if (fault === "missing-recheck")
      options.migration.apply = () => {
        writer.schema = plan.after_digest;
        return { ...plan, writer_endpoint: entry("intent").writer_endpoint };
      };
    expect(await migrateRequestedPreview(options)).toEqual(unverified);
    if (fault === "missing-recheck")
      expect(writer.schema).toBe(plan.after_digest);
    expect(await migrateRequestedPreview(options)).toEqual(unverified);
    expect(applied).toHaveLength(
      fault === "intent" || fault === "missing-recheck" ? 0 : 1
    );
    expect(uploads).toEqual(
      fault === "completion" ? ["intent", "confirmed"] : ["intent"]
    );
    if (fault !== "completion") {
      expect(object("confirmed").live).toBeUndefined();
      expect(await inspectRequestedMigration(options)).toEqual(unverified);
    } else {
      expect(await inspectRequestedMigration(options)).toMatchObject({
        state: "confirmed",
      });
    }
  }, 30000);
}

test("a confirmation has to name the original intent and match the current schema", async () => {
  const { options, entry, object, applied, uploads, writer } =
    await freshMigration();
  expect(await migrateRequestedPreview(options)).toMatchObject({
    state: "migrated",
  });
  const stored = entry("confirmed");
  const live = object("confirmed").live;
  for (const change of [
    { intent_generation: "777" },
    { intent_digest: "b".repeat(64) },
    { writer_endpoint: "c".repeat(64) },
    { build_generation: "9" },
    { approval_generation: "4" },
    { head_ref: "feat/other" },
    { controller_sha: "c".repeat(40) },
    { plan_digest: "9".repeat(64) },
    { before_digest: "a".repeat(64) },
    { after_digest: "c".repeat(64) },
    { run_id: "66666" },
    { observed_at: "2020-01-01T00:00:00.000Z" },
  ]) {
    live.bytes = new TextEncoder().encode(
      JSON.stringify({ ...stored, ...change })
    );
    expect(await inspectRequestedMigration(options)).toEqual(unverified);
  }
  live.bytes = new TextEncoder().encode(JSON.stringify(stored));
  expect(await inspectRequestedMigration(options)).toMatchObject({
    state: "confirmed",
  });
  writer.schema = "3".repeat(64);
  expect(await inspectRequestedMigration(options)).toEqual(unverified);
  expect(uploads).toEqual(["intent", "confirmed"]);
  expect(applied).toHaveLength(1);
}, 60000);

test("two controllers race on the same head and a no-op schema change is still proven once", async () => {
  const { options, records, run, plan } = await freshMigration();
  const calls = [0, 1].map(() =>
    migrationRequest(options, run.desired, records)
  );
  for (const item of calls) {
    item.options.migration.plan.after_digest = plan.before_digest;
    item.plan.after_digest = plan.before_digest;
  }
  const answer = await Promise.all(
    calls.map((c) => migrateRequestedPreview(c.options))
  );
  expect(answer.map((r) => r.state).sort()).toEqual(["migrated", "unknown"]);
  expect(calls.flatMap((c) => c.applied)).toHaveLength(1);
  expect(await inspectRequestedMigration(calls[0].options)).toMatchObject({
    state: "confirmed",
  });
}, 30000);

test("a read-only inspector needs neither an apply handler nor a migration decision", async () => {
  const { options, applied, uploads, decisions } = await freshMigration();
  const { accessToken, plan, readSchema } = options.migration;
  const readOnly = { ...options, migration: { accessToken, plan, readSchema } };
  expect(await migrateRequestedPreview(readOnly)).toEqual(unverified);
  expect(uploads).toEqual([]);
  const result = await migrateRequestedPreview(options);
  expect(result.state).toBe("migrated");
  const before = decisions.length;
  expect(await inspectRequestedMigration(readOnly)).toEqual({
    ...result,
    state: "confirmed",
  });
  expect(decisions.length).toBe(before);
  expect(applied).toHaveLength(1);
  expect(uploads).toEqual(["intent", "confirmed"]);
}, 30000);

for (const stage of ["writer", "completion"] as const) {
  test(`re-read the intent after the final ${stage} decision`, async () => {
    const { options, applied, uploads, hooks, object } = await freshMigration();
    let pending = false;
    let decisions = 0;
    hooks.atWriter = () => {
      pending = true;
    };
    hooks.decision = () => {
      if (!pending) return true;
      if (stage === "completion" && applied.length === 0) return true;
      decisions++;
      if (decisions === (stage === "writer" ? 2 : 4)) {
        object("intent").live.generation = "777";
      }
      return true;
    };
    expect(await migrateRequestedPreview(options)).toEqual(unverified);
    expect(decisions).toBe(stage === "writer" ? 2 : 4);
    expect(applied).toHaveLength(stage === "writer" ? 0 : 1);
    expect(uploads).toEqual(["intent"]);
    expect(object("confirmed").live).toBeUndefined();
  }, 30000);
}

test("unreadable closure history after the intent stops work before the database", async () => {
  const { options, hooks, uploads, applied } = await freshMigration();
  const transport = options.request;
  let blocked = false;
  let checked = false;
  hooks.atWriter = () => {
    blocked = true;
  };
  options.request = (url: string, init: RequestInit) => {
    if (
      blocked &&
      new URL(url).searchParams.get("prefix")?.startsWith("preview-drains/")
    ) {
      checked = true;
      return new Response(null, { status: 403 });
    }
    return transport(url, init);
  };
  expect(await migrateRequestedPreview(options)).toEqual(unverified);
  expect(checked).toBe(true);
  expect(uploads).toEqual(["intent"]);
  expect(applied).toHaveLength(0);
}, 30000);

for (const phase of ["intent", "confirmed"] as const) {
  test(`new ${phase} history during the final decision stops the initial upload`, async () => {
    const { options, hooks, applied, uploads, object } = await freshMigration();
    let decisions = 0;
    hooks.decision = () => {
      if (++decisions === 4) {
        object(phase).live = { generation: "777", bytes: new Uint8Array() };
      }
      return true;
    };
    expect(await migrateRequestedPreview(options)).toEqual(unverified);
    expect(decisions).toBe(4);
    expect(uploads).toEqual([]);
    expect(applied).toEqual([]);
    expect(object(phase).live.generation).toBe("777");
  }, 30000);
}
