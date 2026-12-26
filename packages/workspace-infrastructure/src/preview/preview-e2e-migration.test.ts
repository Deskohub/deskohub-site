import { expect, test } from "bun:test";

const { dispatchFixture } = await import(
  new URL("./dispatch-preview-e2e.test-utils.mjs", import.meta.url).href
);
const { activeRun } = await import(
  new URL("./verify-preview-e2e-run.test-utils.mjs", import.meta.url).href
);
const { publishFixture } = await import(
  new URL("./publish-preview-e2e-status.test-utils.mjs", import.meta.url).href
);
const {
  dispatchRequestedPreviewE2E: dispatch,
  publishPreviewE2EStatus: publish,
} = await import(new URL("./plan-preview-e2e.mjs", import.meta.url).href);
const { verifyPreviewE2ERun: verify } = await import(
  new URL("./verify-preview-e2e-run.mjs", import.meta.url).href
);

const refused = (step: string) => ({
  state: "unknown",
  reason: step + "-unverified",
});

test("no E2E dispatch for an unconfirmed migration", async () => {
  const { options, migrated, posts, journal, decisions } =
    await dispatchFixture();
  migrated.object("confirmed").live = undefined;
  expect(await dispatch(options)).toEqual(refused("dispatch"));
  expect(posts).toHaveLength(0);
  expect(journal.uploads()).toHaveLength(0);
  expect(decisions).toHaveLength(0);
  expect(migrated.applied).toHaveLength(1);
}, 60000);

test("a stale writer stops an active E2E run before the probe", async () => {
  const { verify: input, migrated, sample } = await activeRun();
  const before = sample.probes.length;
  migrated.writer.schema = migrated.plan.before_digest;
  expect(await verify(input)).toEqual(refused("run"));
  expect(sample.probes.length).toBe(before);
  expect(migrated.applied).toHaveLength(1);
}, 60000);

test.each(["label", "success"])(
  "refuse a %s verdict if the original migration disappeared",
  async (mode) => {
    const { status, writer, migrated } = await publishFixture(mode);
    migrated.object("intent").live = undefined;
    expect(await publish(writer)).toEqual(refused("status"));
    expect(status.posts).toHaveLength(0);
    expect(status.decisions).toHaveLength(0);
    expect(migrated.applied).toHaveLength(1);
  },
  90000
);

test("a final withdrawal of the confirmed schema blocks the dispatch POST", async () => {
  const { options, migrated, dispatchHooks, posts, journal } =
    await dispatchFixture();
  dispatchHooks.stored = () => {
    migrated.writer.schema = migrated.plan.before_digest;
  };
  expect(await dispatch(options)).toEqual(refused("dispatch"));
  expect(journal.uploads()).toHaveLength(1);
  expect(posts).toHaveLength(0);
  expect(migrated.applied).toHaveLength(1);
}, 60000);

test("the approved dispatch pins the original migration even if a replacement reports the same result", async () => {
  const f = await activeRun();
  const { verify: input, migrated } = f;
  expect(await verify(input)).toEqual(f.expected());
  const stored = migrated.object("confirmed").live;
  const previous = stored.generation;
  stored.generation = "20901";
  expect(await verify(input)).toEqual(refused("run"));
  stored.generation = previous;
  expect(await verify(input)).toEqual(f.expected());
  expect(migrated.applied).toHaveLength(1);
}, 60000);

test("a later controller cannot credit a successful attempt to a replacement migration record", async () => {
  const f = await publishFixture();
  const { status, writer, migrated } = f;
  migrated.object("confirmed").live.generation = "84444";
  expect(await publish(writer)).toEqual(refused("status"));
  expect(status.posts).toHaveLength(0);
  expect(status.decisions).toHaveLength(0);
  expect(migrated.applied).toHaveLength(1);
}, 60000);

test("the E2E reader has no permission to apply a migration or share a write credential", async () => {
  const f = await dispatchFixture();
  const { options, migrated, posts, journal, decisions } = f;
  const noApply = () => {
    throw new Error("unexpected migration");
  };
  let touched = 0;
  const { plan } = options.migration;
  const hostile = { ...plan };
  Object.defineProperty(hostile, "before_digest", {
    get() {
      touched++;
      return plan.before_digest;
    },
  });
  for (const migration of [
    undefined,
    { ...options.migration, apply: noApply },
    migrated.options.migration,
    { ...options.migration, readSchema: undefined },
    {
      ...options.migration,
      readSchema: () => {
        throw new Error("unknown");
      },
    },
    {
      ...options.migration,
      readSchema: () => ({
        writer_endpoint: "f".repeat(64),
        schema_digest: plan.after_digest,
      }),
    },
    { ...options.migration, plan: hostile },
    {
      ...options.migration,
      plan: { ...plan, plan_digest: plan.before_digest },
    },
    {
      ...options.migration,
      plan: { ...plan, after_digest: plan.before_digest },
    },
    {
      ...options.migration,
      plan: { ...plan, before_digest: plan.after_digest },
    },
    ...[
      options.approvalAccessToken,
      options.sandboxAccessToken,
      options.receiptAccessToken,
      options.dispatchToken,
      options.dispatchJournalToken,
      options.changeAccessToken,
      options.progressAccessToken,
      options.credentials.GH_TOKEN,
      options.credentials.NEON_API_KEY,
      options.credentials.VERCEL_CLIENT_SECRET,
    ].map((accessToken) => ({ ...options.migration, accessToken })),
  ]) {
    expect(await dispatch({ ...options, migration })).toEqual(
      refused("dispatch")
    );
  }
  expect(await dispatch({ ...options, receiptAccessToken: undefined })).toEqual(
    refused("dispatch")
  );
  expect(touched).toBe(0);
  expect(posts).toHaveLength(0);
  expect(journal.uploads()).toHaveLength(0);
  expect(decisions).toHaveLength(0);
  expect(migrated.applied).toHaveLength(1);
}, 90000);

test("an active run loses its proof when the migration changes during the frontend probe", async () => {
  const { verify: input, sample, migrated } = await activeRun();
  const before = sample.probes.length;
  sample.hooks.probe = () => {
    migrated.object("confirmed").live.generation = "99301";
  };
  expect(await verify(input)).toEqual(refused("run"));
  expect(sample.probes.length).toBeGreaterThan(before);
  expect(migrated.applied).toHaveLength(1);
}, 60000);

test("the status writer must still find the approved schema after the human decision", async () => {
  const { status, writer, decisionsForStatus, migrated } =
    await publishFixture("label");
  decisionsForStatus.allow = () => {
    migrated.writer.schema = migrated.plan.before_digest;
    return true;
  };
  expect(await publish(writer)).toEqual(refused("status"));
  expect(status.posts).toHaveLength(0);
  expect(status.decisions.length).toBeGreaterThan(0);
  expect(migrated.applied).toHaveLength(1);
}, 60000);

test("the first migration intent read must survive the controller lookup", async () => {
  const { options, migrated, posts, journal, decisions } =
    await dispatchFixture();
  const request = options.request;
  let changed = false;
  const target = {
    ...options,
    async request(resource: string, init: RequestInit) {
      const result = await request(resource, init);
      const params = new URL(resource).searchParams;
      const prefix = params.get("prefix");
      if (
        !changed &&
        params.get("softDeleted") === "true" &&
        prefix?.startsWith("preview-migrations/") &&
        prefix.endsWith("/intent.json")
      ) {
        changed = true;
        const intent = migrated.object("intent").live;
        const completion = migrated.object("confirmed").live;
        intent.generation = "74823";
        completion.generation = "74824";
        const entry = JSON.parse(new TextDecoder().decode(completion.bytes));
        entry.intent_generation = intent.generation;
        completion.bytes = new TextEncoder().encode(JSON.stringify(entry));
      }
      return result;
    },
  };
  const outcome = await dispatch(target);
  expect(changed).toBe(true);
  expect(outcome).toEqual(refused("dispatch"));
  expect(posts).toHaveLength(0);
  expect(journal.uploads()).toHaveLength(0);
  expect(decisions).toHaveLength(0);
}, 60000);
