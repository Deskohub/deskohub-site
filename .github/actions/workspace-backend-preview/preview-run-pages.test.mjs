import assert from "node:assert/strict";
import { test } from "node:test";
import { runPageLengths } from "./preview-run-pages.mjs";
import { readPreviewCoverageHistory, readPreviewRunHistory } from "./preview-run-history.mjs";
import { coverageTarget, firstListing, runHistory } from "./preview-run-history.test-utils.mjs";

const pageOf = number => firstListing + "&page=" + number;
const listingCalls = calls => calls.filter(call => call.startsWith("workflows/987/runs?"));
const ours = { id: 5000, start: 5 };
const passed = id => [{ target: coverageTarget(), run_id: String(id), run_attempt: "1", state: "passed", flows: "admin" }];

test("a listing below GitHub's filtered search ceiling has fixed full pages and an exact last page", () => {
  assert.deepEqual(runPageLengths(0), [0]);
  assert.deepEqual(runPageLengths(1), [1]);
  assert.deepEqual(runPageLengths(100), [100]);
  assert.deepEqual(runPageLengths(101), [100, 1]);
  assert.deepEqual(runPageLengths(200), [100, 100]);
  assert.deepEqual(runPageLengths(201), [100, 100, 1]);
  assert.deepEqual(runPageLengths(999), [...Array(9).fill(100), 99]);
  for (const total of [1000, 1001, -1, 1.5, "5", NaN, null, undefined, 2 ** 53]) {
    assert.equal(runPageLengths(total), undefined, String(total));
  }
});

test("a matching attempt on a later page is found among neighboring PRs on derived page URLs only", async () => {
  const { input, calls, make, neighbors } = runHistory();
  neighbors(150);
  make(ours);
  assert.deepEqual(await readPreviewRunHistory(input), passed(5000));
  assert.deepEqual(listingCalls(calls), [firstListing, pageOf(2), firstListing, pageOf(2)]);
  assert.deepEqual(calls.filter(call => call.startsWith("runs/")), [
    "runs/5000/attempts/1", "runs/5000/attempts/1/jobs?per_page=100", "runs/5000",
  ]);
  assert.equal(calls.length, 9);
});

test("page boundaries need exactly as many pages as the total, with a Link header only when paged", async () => {
  for (const [count, pages] of [[99, 1], [100, 1], [101, 2], [199, 2], [200, 2], [201, 3], [999, 10]]) {
    const { input, calls, make, neighbors, hooks } = runHistory();
    neighbors(count - 1);
    make(ours);
    const links = [];
    hooks.page = ({ headers }) => links.push(headers.has("link"));
    assert.deepEqual(await readPreviewRunHistory(input), passed(5000), String(count));
    const expected = [firstListing, ...Array.from({ length: pages - 1 }, (_, index) => pageOf(index + 2))];
    assert.deepEqual(listingCalls(calls), [...expected, ...expected], String(count));
    assert.deepEqual(links, Array(pages * 2).fill(pages > 1), String(count));
  }
});

test("a total at GitHub's filtered search ceiling is refused even when every item arrives", async () => {
  const { input, calls, neighbors } = runHistory();
  neighbors(1000);
  assert.equal(await readPreviewRunHistory(input), undefined);
  assert.deepEqual(listingCalls(calls), [firstListing]);
  for (const total of [1000, 5000]) {
    const scenario = runHistory();
    scenario.neighbors(150);
    scenario.hooks.page = ({ body }) => { body.total_count = total; };
    assert.equal(await readPreviewRunHistory(scenario.input), undefined);
    assert.deepEqual(listingCalls(scenario.calls), [firstListing]);
  }
});

test("a single page must stay unpaged and complete", async () => {
  for (const change of [
    ({ headers }) => headers.set("link", '<https://example.test/>; rel="next"'),
    ({ headers }) => headers.set("link", ""),
    ({ body }) => { body.total_count = 101; },
    ({ body }) => { body.workflow_runs.pop(); },
  ]) {
    const { input, calls, make, hooks } = runHistory();
    make();
    hooks.page = change;
    assert.equal(await readPreviewRunHistory(input), undefined);
    assert.deepEqual(listingCalls(calls), [firstListing]);
  }
});

const refusals = {
  "missing link on the first page": ({ page, headers }) => page === 1 && headers.delete("link"),
  "missing link on the last page": ({ page, headers }) => page === 2 && headers.delete("link"),
  "short first page": ({ page, body }) => page === 1 && body.workflow_runs.pop(),
  "truncated last page": ({ page, body }) => page === 2 && body.workflow_runs.pop(),
  "empty last page": ({ page, body }) => page === 2 && body.workflow_runs.splice(0),
  "overlong last page": ({ page, body }) => page === 2 && body.workflow_runs.push(body.workflow_runs[0]),
  "overlong first page": ({ page, body }) => page === 1 && body.workflow_runs.push(body.workflow_runs[0]),
  "missing last page items": ({ page, body }) => page === 2 && delete body.workflow_runs,
  "unbounded total": ({ page, body }) => page === 2 && (body.total_count = 201),
  "shrinking total": ({ page, body }) => page === 2 && (body.total_count = 100),
  "textual total": ({ page, body }) => page === 2 && (body.total_count = "151"),
  "missing total": ({ page, body }) => page === 2 && delete body.total_count,
  "duplicate identity on another page": ({ page, body }) => page === 2 && (body.workflow_runs[0] = structuredClone(body.workflow_runs[1])) &&
    (body.workflow_runs[0].id = 100),
  "malformed run on a later page": ({ page, body }) => page === 2 && (body.workflow_runs[3].created_at = "2026-03-01T00:00:00Z"),
  "foreign run on a later page": ({ page, body }) => page === 2 && (body.workflow_runs[3].head_branch = "topic"),
};

for (const [name, change] of Object.entries(refusals)) {
  test("refuse a paged listing with " + name, async () => {
    const { input, make, neighbors, hooks } = runHistory();
    neighbors(150);
    make(ours);
    hooks.page = change;
    assert.equal(await readPreviewRunHistory(input), undefined);
  });
}

test("every later page read is required: outages stop the listing", async () => {
  for (const answer of [
    () => new Response(null, { status: 502 }),
    () => { throw new Error("synthetic transport refusal"); },
    () => new Response("{"),
    () => new Response(" ".repeat(1024 * 1024 + 1)),
    () => Object.defineProperty(Response.json({}), "url", { value: "https://example.test/" }),
  ]) {
    for (const outage of [2, 3]) {
      const { input, calls, make, neighbors, hooks } = runHistory();
      neighbors(250);
      make(ours);
      hooks.read = key => key === pageOf(outage) ? answer() : undefined;
      assert.equal(await readPreviewRunHistory(input), undefined);
      assert.equal(calls.at(-1), pageOf(outage));
    }
  }
});

test("a relisting must repeat every page identity in the same order and the same total", async () => {
  const drifts = {
    "a new run": ({ make }) => make({ id: 9500, forTarget: coverageTarget("77"), start: 2 }),
    "a vanished run": ({ records }) => records.splice(120, 1),
    "a swap across pages": ({ records }) => {
      [records[50], records[120]] = [records[120], records[50]];
    },
    "a swap within a page": ({ records }) => {
      [records[110], records[120]] = [records[120], records[110]];
    },
    "a changed neighbor": ({ records }) => { records[140].run.status = "in_progress"; records[140].run.conclusion = null; },
  };
  for (const [name, drift] of Object.entries(drifts)) {
    const scenario = runHistory();
    scenario.neighbors(150);
    scenario.make(ours);
    let changed = false;
    scenario.hooks.read = key => {
      if (!changed && key === "runs/5000") {
        changed = true;
        drift(scenario);
      }
    };
    assert.equal(await readPreviewRunHistory(scenario.input), undefined, name);
    assert.ok(changed, name);
  }
});

test("listing order is part of the history: the same runs in a new order are not the same listing", async () => {
  const { input, records, neighbors, make, hooks } = runHistory();
  neighbors(3);
  make(ours);
  hooks.read = key => { if (key === "runs/5000") records.reverse(); };
  assert.equal(await readPreviewRunHistory(input), undefined);
});

test("a run arriving while one listing is read shifts a run onto the next page and is refused", async () => {
  const { input, calls, records, neighbors, make, hooks } = runHistory();
  neighbors(150);
  make(ours);
  hooks.read = key => {
    // Page 1 was read before the arrival; the newest-first listing shifts by one.
    if (key === pageOf(2) && calls.length === 3) records.unshift(records.pop());
  };
  assert.equal(await readPreviewRunHistory(input), undefined);
  assert.deepEqual(listingCalls(calls), [firstListing, pageOf(2)]);
});

test("the coverage digest covers every page", async () => {
  const { input, make, neighbors } = runHistory();
  neighbors(150);
  make(ours);
  const paged = await readPreviewCoverageHistory(input);
  const single = runHistory();
  single.make(ours);
  assert.deepEqual(paged, await readPreviewCoverageHistory(single.input));
  make({ id: 901, attempt: 2, start: 30 });
  const more = await readPreviewCoverageHistory(input);
  assert.notEqual(more.historyDigest, paged.historyDigest);
  assert.deepEqual(more.runs.map(run => run.run_id), ["901", "5000"]);
});
