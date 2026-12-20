import { expect, test } from "bun:test";

const { requestedFlows } = await import(
  new URL("./plan-preview-e2e.test-utils.mjs", import.meta.url).href
);
const { publishFixture } = await import(
  new URL("./publish-preview-e2e-status.test-utils.mjs", import.meta.url).href
);
const { completeConfirmedRun, dispatchFixture, waitNextSecond } = await import(
  new URL("./dispatch-preview-e2e.test-utils.mjs", import.meta.url).href
);
const {
  dispatchRequestedPreviewE2E: dispatch,
  publishPreviewE2EStatus: publish,
} = await import(new URL("./plan-preview-e2e.mjs", import.meta.url).href);

test("a full page of other PRs cannot hide the approved run from verification or status publication", async () => {
  const sample = await requestedFlows();
  sample.history.neighbors(100);
  const f = await publishFixture("success", sample);
  expect(f.posts).toHaveLength(1);
  expect(f.journal.uploads()).toHaveLength(1);
  expect(f.starts.uploads()).toHaveLength(1);
  const pages: number[] = [];
  f.history.hooks.page = ({ page }: { page: number }) => pages.push(page);
  expect(await publish(f.writer)).toEqual({
    state: "published",
    kind: "passed",
    flows: "admin",
  });
  expect(f.status.posts).toHaveLength(1);
  expect(pages).toContain(2);
  expect(f.history.records.at(-1).run).toMatchObject({
    id: 200,
    status: "completed",
  });
  f.history.hooks.page = ({
    page,
    body,
  }: {
    page: number;
    body: { workflow_runs: unknown[] };
  }) => {
    if (page === 2) body.workflow_runs = [];
  };
  expect(await publish(f.writer)).toEqual({
    state: "unknown",
    reason: "status-unverified",
  });
  expect(f.status.posts).toHaveLength(1);
  expect(f.posts).toHaveLength(1);
}, 60000);

test("protected dispatch sees the covered selection on a later page and refuses incomplete evidence", async () => {
  const f = await dispatchFixture();
  f.history.neighbors(100);
  const { run } = await completeConfirmedRun(f);
  expect(f.posts[0].inputs.flows).toBe("admin");
  expect(await dispatch(f.options)).toMatchObject({ state: "covered" });
  expect(f.posts).toHaveLength(1);
  f.pr.body = "## E2E flows\n- admin\n- payments\n";
  let pages = 0;
  f.history.hooks.page = ({
    page,
    body,
  }: {
    page: number;
    body: { total_count: number };
  }) => {
    if (page === 2 && ++pages === 2) body.total_count++;
  };
  expect(await dispatch(f.options)).toEqual({
    state: "unknown",
    reason: "dispatch-unverified",
  });
  expect(pages).toBe(2);
  expect(f.journal.uploads()).toHaveLength(1);
  expect(f.starts.uploads()).toHaveLength(1);
  expect(f.posts).toHaveLength(1);
  delete f.history.hooks.page;
  await waitNextSecond(run.updated_at);
  expect(await dispatch(f.options)).toMatchObject({
    state: "dispatched",
    flows: "payments",
  });
  expect(f.posts).toHaveLength(2);
  expect(f.posts[1].inputs.flows).toBe("payments");
}, 60000);
