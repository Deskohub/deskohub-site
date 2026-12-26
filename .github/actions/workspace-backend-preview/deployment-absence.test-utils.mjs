// Synthetic GitHub and Vercel state for the deployment absence check.
import assert from "node:assert/strict";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { deploymentEnvironment, projectId, repositoryId, teamId } from "./target.mjs";

export const credentials = Object.freeze({
  GH_TOKEN: "stub-github-token",
  VERCEL_CLIENT_ID: "stub-client-id",
  VERCEL_CLIENT_SECRET: "stub-client-secret",
  VERCEL_INSTALLATION_ID: "stub-installation-id",
});
const bot = { login: "vercel[bot]" };
const repositoryPath = "/repos/Deskohub/deskohub-site";

/** One synthetic PR preview: its desired environment and Vercel state. */
export const preview = ({ number = 45, sha = "b".repeat(40), ref = `feat/pr-${number}`, id = `dpl_pr${number}` } = {}) => {
  const host = `workspace-pr${number}-abc.vercel.app`;
  return {
    number, sha, ref, id, host,
    desired: desiredPreviewEnvironment({ repository_id: repositoryId, pr_number: number, head_sha: sha, head_ref: ref }),
    deployment: {
      id, projectId, ownerId: teamId, target: null, public: false, readyState: "READY", url: host,
      gitSource: { type: "github", repoId: repositoryId, prId: number, ref, sha },
    },
  };
};

export const record = (id, sha, extra = {}) => ({
  id, sha, ref: sha, environment: deploymentEnvironment, creator: bot,
  created_at: "2026-12-01T00:00:00Z", ...extra,
});
export const status = (id, state, url, extra = {}) => ({
  id, state, environment_url: url, creator: bot, created_at: "2026-12-01T00:01:00Z", ...extra,
});

/** The GitHub branch ref body for one exact branch head. */
export const branchRef = (ref, sha) => ({
  ref: `refs/heads/${ref}`,
  node_id: "REF_synthetic",
  url: `https://api.github.com${repositoryPath}/git/refs/heads/${ref}`,
  object: { type: "commit", sha, url: `https://api.github.com${repositoryPath}/git/commits/${sha}` },
});

/** The PR's branch at its head and no deployment of its SHA. */
export const world = (pr = preview()) => ({
  branches: { [pr.ref]: branchRef(pr.ref, pr.sha) },
  records: { [pr.sha]: [] },
  statuses: {},
  deployments: {},
  fail: {},
});

/** Adds another PR's successful preview of the same commit, as GitHub and Vercel report it. */
export const addSibling = (state, sibling, recordId, extra = {}) => {
  (state.records[sibling.sha] ??= []).push(record(recordId, sibling.sha, extra));
  state.statuses[recordId] = [status(recordId * 10, "success", `https://${sibling.host}`)];
  state.deployments[sibling.host] = sibling.deployment;
  return sibling;
};

/**
 * A transport over the synthetic state. `fail` maps a path to a response
 * override; `before(url)` runs ahead of every lookup to mutate the state.
 */
export function transport(state, { before = () => {} } = {}) {
  const calls = [];
  const request = async (input, options) => {
    const url = new URL(input);
    calls.push({ method: options?.method ?? "GET", url: url.href, path: url.pathname });
    assert.equal(options?.redirect, "error");
    before(url);
    if (state.fail[url.pathname]) return state.fail[url.pathname](url);
    if (url.origin === "https://api.github.com") {
      assert.equal(options.method ?? "GET", "GET");
      assert.equal(options.headers.Authorization, `Bearer ${credentials.GH_TOKEN}`);
      const branchPrefix = `${repositoryPath}/git/ref/heads/`;
      if (url.pathname.startsWith(branchPrefix)) {
        assert.equal(url.search, "");
        const name = url.pathname.slice(branchPrefix.length).split("/").map(decodeURIComponent).join("/");
        const body = state.branches[name];
        return body ? Response.json(body) : Response.json({ message: "Not Found" }, { status: 404 });
      }
      assert.equal(url.searchParams.get("page"), "1");
      if (url.pathname === `${repositoryPath}/deployments`) {
        assert.equal(url.searchParams.get("environment"), deploymentEnvironment);
        return Response.json(state.records[url.searchParams.get("sha")] ?? []);
      }
      const match = url.pathname.match(/\/deployments\/([0-9]+)\/statuses$/);
      assert.ok(match, `Unexpected GitHub lookup ${url.pathname}`);
      return Response.json(state.statuses[match[1]] ?? []);
    }
    assert.equal(url.origin, "https://api.vercel.com");
    if (url.pathname === "/v2/oauth/access_token") {
      return Response.json({ access_token: "stub-minted-token", token_type: "Bearer" });
    }
    assert.equal(options.method ?? "GET", "GET");
    if (url.pathname === `/v9/projects/${projectId}`) {
      return Response.json({ id: projectId, accountId: teamId, ssoProtection: { deploymentType: "preview" } });
    }
    if (url.pathname.startsWith("/v4/aliases/")) return new Response(null, { status: 404 });
    const host = url.pathname.replace("/v13/deployments/", "");
    return state.deployments[host] ? Response.json(state.deployments[host]) : new Response(null, { status: 404 });
  };
  return { request, calls };
}
