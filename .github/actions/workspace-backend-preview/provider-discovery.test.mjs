import { previewDatabaseEndpoint } from "../../../packages/workspace-cloud-run/src/preview-identity.mjs";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { previewBindingReader, previewDeploymentBindingReader } from "./provider-discovery.mjs";
import { deploymentEnvironment, repositoryId } from "./target.mjs";

// Synthetic GitHub, Vercel and Neon. Every value is a stub.
const vercelProject = "prj_7FliQBcbBiBwGaO2JLrigicnXCRd";
const team = "team_MgMQ4MEWijWnYa1R48C2JU5e";
const neonProjectId = "integration-project";
const credentials = {
  GH_TOKEN: "stub-github-token",
  VERCEL_CLIENT_ID: "stub-client-id",
  VERCEL_CLIENT_SECRET: "stub-client-secret",
  VERCEL_INSTALLATION_ID: "stub-installation-id",
  NEON_API_KEY: "stub-neon-key",
};
const number = 45;
const sha = "b".repeat(40);
const ref = "feat/pr-45";
const host = "workspace-pr45-abc.vercel.app";
const deploymentId = "dpl_pr45";
const branchId = "br-exact-1";
const desired = desiredPreviewEnvironment({ repository_id: repositoryId, pr_number: number, head_sha: sha, head_ref: ref });
const bot = { login: "vercel[bot]" };

const world = () => ({
  records: [{ id: 67, sha, environment: deploymentEnvironment, creator: bot, created_at: "2026-12-01T00:00:00Z" }],
  statuses: [{ id: 670, state: "success", environment_url: `https://${host}/`, creator: bot, created_at: "2026-12-01T00:01:00Z" }],
  deployment: {
    id: deploymentId, projectId: vercelProject, ownerId: team, target: null, public: false, readyState: "READY", url: host,
    gitSource: { type: "github", repoId: repositoryId, prId: number, ref, sha },
  },
  branch: {
    id: branchId, project_id: neonProjectId, parent_id: "br-main-0", name: `preview/${ref}`,
    current_state: "ready", default: false, primary: false, protected: false,
  },
  endpoints: [{ id: "ep-exact-1", branch_id: branchId, project_id: neonProjectId, type: "read_write", host: "ep-exact-1.eu-central-1.aws.neon.tech" }],
});

/** One transport over the synthetic world; `onVercel` runs before each Vercel deployment read. */
const transport = (state, { onVercel } = {}) => {
  const calls = [];
  const request = async (input) => {
    const url = new URL(String(input));
    calls.push(url.pathname);
    if (url.origin === "https://api.github.com") {
      if (url.pathname.endsWith("/statuses")) return Response.json(state.statuses);
      return Response.json(state.records);
    }
    if (url.origin === "https://api.vercel.com") {
      if (url.pathname === "/v2/oauth/access_token") return Response.json({ access_token: "stub-minted-token", token_type: "Bearer" });
      if (url.pathname === `/v9/projects/${vercelProject}`) {
        return Response.json({ id: vercelProject, accountId: team, ssoProtection: { deploymentType: "preview" } });
      }
      if (url.pathname.startsWith("/v4/aliases/")) return new Response(null, { status: 404 });
      onVercel?.();
      return url.pathname === `/v13/deployments/${host}` ? Response.json(state.deployment) : new Response(null, { status: 404 });
    }
    assert.equal(url.origin, "https://console.neon.tech");
    const base = `/api/v2/projects/${neonProjectId}/branches`;
    if (url.pathname === base) return Response.json({ branches: [state.branch], annotations: {} });
    if (url.pathname === `${base}/${branchId}`) return Response.json({ branch: state.branch });
    if (url.pathname === `${base}/${branchId}/endpoints`) return Response.json({ endpoints: state.endpoints });
    return new Response(null, { status: 404 });
  };
  return { request, calls };
};

const read = (factory, state, options) => {
  const { request, calls } = transport(state, options);
  return { result: factory({ credentials, neonProjectId, request })(desired), calls };
};

describe("previewDeploymentBindingReader", () => {
  test("binds the verified deployment, its canonical origin and the Neon branch from one lookup each", async () => {
    const { result, calls } = read(previewDeploymentBindingReader, world());
    assert.deepEqual(await result, {
      vercel_deployment_id: deploymentId,
      neon_project_id: neonProjectId,
      neon_branch_id: branchId,
      database_endpoint: previewDatabaseEndpoint("postgresql://ep-exact-1.eu-central-1.aws.neon.tech/neondb"),
      deployment_origin: `https://${host}`,
    });
    assert.equal(calls.filter((path) => path === `/v13/deployments/${host}`).length, 1);
    assert.equal(calls.filter((path) => path === `/api/v2/projects/${neonProjectId}/branches`).length, 1);
  });

  test("approval keeps exactly its three identifiers", async () => {
    assert.deepEqual(await read(previewBindingReader, world()).result, {
      vercel_deployment_id: deploymentId,
      neon_project_id: neonProjectId,
      neon_branch_id: branchId,
    });
  });

  test("yields nothing on drift or malformed metadata", async () => {
    for (const factory of [previewDeploymentBindingReader, previewBindingReader]) {
      const cases = [
        (state) => { state.statuses[0].environment_url = `https://${host.toUpperCase()}`; },
        (state) => { state.statuses[0].environment_url = "https://workspace.pr45.vercel.app"; },
        (state) => { state.statuses[0].environment_url = `https://${host}/path`; },
        (state) => { state.statuses[0].environment_url = `https://${"a".repeat(64)}.vercel.app`; },
        (state) => { state.deployment = { ...state.deployment, gitSource: { ...state.deployment.gitSource, sha: "c".repeat(40) } }; },
        (state) => { state.records = [{ ...state.records[0], id: "67" }]; },
        (state) => { state.branch = { ...state.branch, name: "preview/feat/other" }; },
        (state) => { state.endpoints = []; },
      ];
      for (const change of cases) {
        const state = world();
        change(state);
        assert.equal(await read(factory, state).result, undefined, String(change));
      }
      // A newer successful status lands while Vercel is being read.
      const state = world();
      const drift = () => state.statuses.push({ ...state.statuses[0], id: 671, created_at: "2026-12-02T00:00:00Z" });
      assert.equal(await read(factory, state, { onVercel: drift }).result, undefined);
    }
  });

  test("refuses untrusted configuration without a reader", () => {
    const { request } = transport(world());
    for (const factory of [previewDeploymentBindingReader, previewBindingReader]) {
      assert.equal(factory({ credentials, neonProjectId: "Bad Project", request }), undefined);
      assert.equal(factory({ credentials, neonProjectId }), undefined);
      assert.equal(factory({ credentials: { ...credentials, NEON_API_KEY: undefined }, neonProjectId, request }), undefined);
      assert.equal(factory({ credentials: { ...credentials, VERCEL_CLIENT_ID: " padded" }, neonProjectId, request }), undefined);
    }
  });
});
