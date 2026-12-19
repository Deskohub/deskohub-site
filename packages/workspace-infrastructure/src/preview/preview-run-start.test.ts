import { expect, test } from "bun:test";

const { dispatchRequestedPreviewE2E: dispatch } = await import(
  new URL("./plan-preview-e2e.mjs", import.meta.url).href
);
const { dispatchFixture } = await import(
  new URL("./dispatch-preview-e2e.test-utils.mjs", import.meta.url).href
);
const { evidenceDigest } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs",
    import.meta.url
  ).href
);

const refused = { state: "unknown", reason: "dispatch-unverified" };

test("a single confirmed start binds the exact active attempt to the sole stored intent", async () => {
  const { options, journal, starts, started, record, posts } =
    await dispatchFixture();
  const outcome = await dispatch(options);
  expect(outcome).toEqual({
    state: "dispatched",
    run_id: "100",
    flows: "admin",
  });
  expect(journal.uploads()).toHaveLength(1);
  expect(starts.uploads()).toHaveLength(1);
  const intent = record();
  const { name, entry } = started();
  const request = intent.entry;
  expect(name).toBe(
    `preview-e2e-starts/v1/${request.environment_id}/${request.head_sha}/${request.generation}/100.json`
  );
  expect(entry).toEqual({
    schema: "workspace-preview-run-start/v1",
    repository_id: request.repository_id,
    pr_number: request.pr_number,
    environment_id: request.environment_id,
    head_sha: request.head_sha,
    deployment_id: request.deployment_id,
    generation: request.generation,
    e2e_run_id: "100",
    history_digest: request.history_digest,
    intent_generation: intent.stored.live.generation,
    intent_digest: evidenceDigest(request),
    observed_at: expect.any(String),
  });
  expect(entry.observed_at >= request.observed_at).toBe(true);
  expect(await dispatch(options)).toEqual({ state: "wait" });
  expect(posts).toHaveLength(1);
  expect(starts.uploads()).toHaveLength(1);
}, 60000);

test.each([
  "lost reply",
  "rewritten start",
  "prior intent changed",
  "new demand",
  "lease lost",
  "run vanished",
])(
  "an unconfirmed run start cannot be published twice after %s",
  async (fault) => {
    const {
      options,
      dispatchHooks,
      record,
      started,
      journal,
      starts,
      pr,
      history,
      sample,
      posts,
    } = await dispatchFixture();
    const demand = pr.body;
    dispatchHooks.started = () => {
      if (fault === "lost reply") throw new Error("lost receipt");
      if (fault === "rewritten start")
        starts.write(started().name, started().stored.live.bytes);
      if (fault === "prior intent changed")
        journal.write(record().name, record().stored.live.bytes);
      if (fault === "new demand") pr.body = "## E2E flows\n- all\n";
      if (fault === "lease lost") sample.run.lease.acquired = false;
      if (fault === "run vanished") history.records.length = 0;
    };
    expect(await dispatch(options)).toEqual(refused);
    expect(starts.uploads()).toHaveLength(1);
    pr.body = demand;
    sample.run.lease.acquired = true;
    await dispatch(options);
    expect(journal.uploads()).toHaveLength(1);
    expect(posts).toHaveLength(1);
    expect(starts.uploads()).toHaveLength(1);
  },
  60000
);

test("permission withdrawn after GitHub starts the run withholds the confirmation", async () => {
  const { options, dispatchHooks, journal, starts, posts } =
    await dispatchFixture();
  dispatchHooks.approve = () => posts.length === 0;
  expect(await dispatch(options)).toEqual(refused);
  expect(journal.uploads()).toHaveLength(1);
  expect(posts).toHaveLength(1);
  expect(starts.uploads()).toHaveLength(0);
}, 60000);
