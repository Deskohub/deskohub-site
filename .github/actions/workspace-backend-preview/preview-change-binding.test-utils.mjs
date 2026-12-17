// Synthetic GitHub, Vercel and Neon answering for two heads of one PR. Every
// value is a stub; nothing here reaches the network. The transport answers
// reads only and records each request's method and path.
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { deploymentEnvironment, repositoryId } from "./target.mjs";

export const vercelProject = "prj_7FliQBcbBiBwGaO2JLrigicnXCRd";
const team = "team_MgMQ4MEWijWnYa1R48C2JU5e";
export const neonProjectId = "integration-project";
export const credentials = Object.freeze({
  GH_TOKEN: "stub-github-token",
  VERCEL_CLIENT_ID: "stub-client-id",
  VERCEL_CLIENT_SECRET: "stub-client-secret",
  VERCEL_INSTALLATION_ID: "stub-installation-id",
  NEON_API_KEY: "stub-neon-key",
});
export const prNumber = 45;
export const ref = "feat/pr-45";
export const shaA = "a".repeat(40);
export const shaB = "b".repeat(40);
export const branchId = "br-exact-1";
const bot = { login: "vercel[bot]" };

export const desiredAt = (headSha, { number = prNumber, headRef = ref } = {}) =>
  desiredPreviewEnvironment({ repository_id: repositoryId, pr_number: number, head_sha: headSha, head_ref: headRef });

/** One head's GitHub record, newest status and Vercel deployment. */
export const head = (sha, label, id) => ({
  records: [{ id, sha, environment: deploymentEnvironment, creator: bot, created_at: "2026-12-01T00:00:00Z" }],
  statuses: [{ id: id * 10, state: "success", environment_url: `https://workspace-pr45-${label}.vercel.app/`, creator: bot, created_at: "2026-12-01T00:01:00Z" }],
  deployment: {
    id: `dpl_pr45${label}`, projectId: vercelProject, ownerId: team, target: null, public: false, readyState: "READY",
    url: `workspace-pr45-${label}.vercel.app`,
    gitSource: { type: "github", repoId: repositoryId, prId: prNumber, ref, sha },
  },
});

export const world = () => ({
  heads: { [shaA]: head(shaA, "aaa", 67), [shaB]: head(shaB, "bbb", 68) },
  branch: {
    id: branchId, project_id: neonProjectId, parent_id: "br-main-0", name: `preview/${ref}`,
    current_state: "ready", default: false, primary: false, protected: false,
  },
  endpoints: [{ id: "ep-exact-1", branch_id: branchId, project_id: neonProjectId, type: "read_write", host: "ep-exact-1.eu-central-1.aws.neon.tech" }],
});

/** The exact approval row of `sha` in `state`. */
export const approvalAt = (state, sha) => ({
  repository_id: String(repositoryId),
  pr_number: String(prNumber),
  head_sha: sha,
  head_ref: ref,
  vercel_deployment_id: state.heads[sha].deployment.id,
  neon_project_id: neonProjectId,
  neon_branch_id: state.branch.id,
});

/**
 * A read-only transport over `state`. `onDeployment(sha, count)` runs before
 * each Vercel deployment read of a head, with the count of earlier reads of
 * that head, and may change `state`.
 */
export const transport = (state, { onDeployment } = {}) => {
  const calls = [];
  const reads = {};
  const request = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    calls.push({ method, path: url.pathname });
    if (url.origin === "https://api.github.com") {
      if (method !== "GET") return new Response(null, { status: 405 });
      const statuses = url.pathname.match(/\/deployments\/(\d+)\/statuses$/);
      if (statuses) {
        const entry = Object.values(state.heads).find(({ records }) => records.some(({ id }) => id === Number(statuses[1])));
        return Response.json(entry?.statuses ?? []);
      }
      return Response.json(state.heads[url.searchParams.get("sha")]?.records ?? []);
    }
    if (url.origin === "https://api.vercel.com") {
      if (url.pathname === "/v2/oauth/access_token") {
        return method === "POST"
          ? Response.json({ access_token: "stub-minted-token", token_type: "Bearer" })
          : new Response(null, { status: 405 });
      }
      if (method !== "GET") return new Response(null, { status: 405 });
      if (url.pathname === `/v9/projects/${vercelProject}`) {
        return Response.json({ id: vercelProject, accountId: team, ssoProtection: { deploymentType: "preview" } });
      }
      if (url.pathname.startsWith("/v4/aliases/")) return new Response(null, { status: 404 });
      const entry = Object.entries(state.heads).find(([, { deployment }]) => url.pathname === `/v13/deployments/${deployment.url}`);
      if (!entry) return new Response(null, { status: 404 });
      const [sha] = entry;
      const count = reads[sha] ?? 0;
      reads[sha] = count + 1;
      onDeployment?.(sha, count);
      return Response.json(state.heads[sha].deployment);
    }
    if (url.origin !== "https://console.neon.tech" || method !== "GET") return new Response(null, { status: 405 });
    const base = `/api/v2/projects/${neonProjectId}/branches`;
    const id = state.branch.id;
    if (url.pathname === base) return Response.json({ branches: [state.branch], annotations: {} });
    if (url.pathname === `${base}/${id}`) return Response.json({ branch: state.branch });
    if (url.pathname === `${base}/${id}/endpoints`) return Response.json({ endpoints: state.endpoints });
    return new Response(null, { status: 404 });
  };
  return { request, calls };
};
