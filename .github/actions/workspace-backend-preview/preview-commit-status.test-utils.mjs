import assert from "node:assert/strict";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { repository, repositoryId } from "./target.mjs";

// A synthetic GitHub. Every value is a stub; nothing here reaches GitHub.
export const githubToken = "synthetic-github-read";
export const statusToken = "synthetic-github-status";
export const headSha = "a".repeat(40);
export const api = `https://api.github.com/repos/${repository}/`;
export const statusesUrl = `${api}commits/${headSha}/statuses?per_page=100`;
export const postUrl = `${api}statuses/${headSha}`;
export const runUrl = (id) => `https://github.com/${repository}/actions/runs/${id}`;

export const desiredFor = (change = {}) =>
  desiredPreviewEnvironment({
    repository_id: repositoryId,
    pr_number: 41,
    head_sha: headSha,
    head_ref: "feature/status",
    ...change,
  });

const bot = { login: "github-actions[bot]", id: 41898282, type: "Bot" };

/** One listed commit status, as GitHub returns it. */
export const status = (id, created_at, change = {}) => ({
  id,
  node_id: `SC_${id}`,
  url: `${api}statuses/${headSha}`,
  state: "pending",
  description: "Protected preview E2E is running",
  target_url: runUrl(500),
  context: "Workspace E2E",
  created_at,
  updated_at: created_at,
  creator: { ...bot },
  ...change,
});

/** The default history, newest first: one unrelated and two Workspace E2E statuses. */
export const defaultStatuses = () => [
  status(30, "2026-12-01T10:03:00Z", { context: "Workspace E2E allocation", description: "Allocated" }),
  status(20, "2026-12-01T10:02:00Z"),
  status(15, "2026-12-01T10:01:30Z", { context: "Vercel", creator: { login: "vercel[bot]" }, target_url: "https://vercel.com/x" }),
  status(10, "2026-12-01T10:01:00Z", { state: "failure", description: null, target_url: null }),
];

/** What `readPreviewCommitStatus` reports for the default history. */
export const defaultBefore = () => ({
  id: "20",
  state: "pending",
  description: "Protected preview E2E is running",
  target_url: runUrl(500),
});

export const json = (value, init = {}) =>
  new Response(typeof value === "string" ? value : JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });

/**
 * A synthetic commit with mutable `statuses`, newest first. A POST prepends
 * the created status like GitHub does. `hooks.read(index)` and
 * `hooks.post(init, created)` may return a replacement response or change
 * `statuses`; `hooks.authorize()` replaces the approval answer.
 */
export function statusFixture() {
  const calls = [];
  const posts = [];
  const hooks = {};
  const state = { statuses: defaultStatuses(), reads: 0, authorizations: 0, nextId: 900 };
  const request = async (url, init, ...rest) => {
    assert.equal(rest.length, 0);
    calls.push({ url, init });
    if (init.method === "POST") {
      const body = JSON.parse(init.body);
      posts.push({ url, init, body });
      const created = status(state.nextId++, "2026-12-01T10:05:00Z", {
        state: body.state,
        description: body.description,
        target_url: body.target_url,
        context: body.context,
        url: postUrl,
      });
      const replaced = await hooks.post?.(init, created);
      if (replaced) return replaced;
      state.statuses.unshift(created);
      return json(created, { status: 201 });
    }
    assert.equal(init.method, "GET");
    assert.equal(url, statusesUrl);
    const replaced = await hooks.read?.(state.reads++, state);
    if (replaced) return replaced;
    return json(structuredClone(state.statuses));
  };
  const authorize = async (...args) => {
    state.authorizations++;
    assert.equal(args.length, 0);
    return hooks.authorize ? hooks.authorize() : true;
  };
  const readInput = { desired: desiredFor(), githubToken, request };
  const writeInput = {
    desired: desiredFor(),
    githubToken,
    statusToken,
    request,
    authorize,
    recheck: async () => true,
    before: defaultBefore(),
    runId: "777",
    kind: "passed",
    flows: "payments,admin",
  };
  return { calls, posts, hooks, state, readInput, writeInput, authorizations: () => state.authorizations };
}

/** Each request as `METHOD path`, relative to the repository API. */
export const paths = (fixture) => fixture.calls.map(({ url, init }) => `${init.method} ${url.slice(api.length)}`);
