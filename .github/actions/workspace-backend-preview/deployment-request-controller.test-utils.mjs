import assert from "node:assert/strict";
import { deploymentConfirmationKey } from "./deployment-confirmation-journal.mjs";
import { deploymentRequestKey } from "./deployment-request-journal.mjs";
import { accessToken, timedRecordWorld } from "./drain-receipt.test-utils.mjs";
import { mintedToken, protectedRun, setup, sha } from "./provider-inventory.test-utils.mjs";
import { ownerId, projectId, repositoryId, teamId } from "./target.mjs";

const deploymentRequestToken = "synthetic-frontend-request";

export function frontendSandbox(number = 1, ledger) {
  const suite = setup();
  const candidate = suite.add(number, sha("a"));
  const { options, record, lease } = protectedRun(suite, candidate);
  const desired = candidate.requested.environment;
  const { world } = suite;
  suite.approvals.length = world.githubDeployments.length = 0;
  world.deployments.clear();
  world.branches.clear();
  return { ...frontendTransport(suite, options, desired, ledger, true), candidate, record, lease };
}

export function frontendTransport(suite, options, desired, ledger, empty = false) {
  const { world } = suite;
  const number = Number(desired.resources.pr_number);
  const pr = world.prs.get(number);
  pr.user.type = "User";
  Object.assign(world.project, {
    name: "deskohub-workspace-site", rootDirectory: "apps/deskohub-workspace",
    link: { type: "github", org: "Deskohub", repo: "deskohub-site", repoId: repositoryId,
      repoOwnerId: ownerId, productionBranch: "main" },
  });
  const events = [];
  const posts = [];
  const reviews = [];
  const list = [];
  const hooks = {};
  const storage = ledger ?? timedRecordWorld();
  const key = deploymentRequestKey(desired.environment_id, desired.version.head_sha);
  const confirmation = deploymentConfirmationKey(desired.environment_id, desired.version.head_sha);
  const optionsForReview = {
    changeAccessToken: "stub-change", progressAccessToken: "stub-progress", ...options,
    deploymentRequestToken,
    async request(input, init) {
      const url = new URL(input);
      const event = async name => {
        events.push(name);
        return hooks[name]?.(url, init);
      };
      if (url.hostname === "api.vercel.com" && url.pathname === "/v13/deployments") {
        assert.equal(init.method, "POST");
        posts.push(JSON.parse(init.body));
        const deployment = {
          id: hooks.deploymentId ?? "dpl_frontend" + number, name: world.project.name, projectId, ownerId: teamId, target: null,
          type: "LAMBDAS", public: false, readyState: "QUEUED", createdAt: Date.now(),
          gitSource: { ...posts.at(-1).gitSource, prId: number },
          meta: {
            githubCommitRef: posts.at(-1).gitSource.ref, githubRepoId: String(posts.at(-1).gitSource.repoId),
            githubCommitSha: posts.at(-1).gitSource.sha, githubPrId: String(number),
          },
        };
        world.deployments.set(deployment.id, deployment);
        return await event("create") ?? Response.json(deployment);
      }
      if (url.pathname === "/v7/deployments") {
        assert.equal(init.headers.Authorization, "Bearer " + mintedToken);
        return await event("branch-list") ?? Response.json({
          deployments: list, pagination: { count: list.length, next: null, prev: null },
        });
      }
      if (url.hostname === "storage.googleapis.com" && (empty
          ? init.headers.Authorization !== "Bearer " + options.approvalAccessToken
          : init.headers.Authorization === "Bearer " + deploymentRequestToken ||
            init.headers.Authorization === "Bearer " + options.receiptAccessToken)) {
        const name = url.searchParams.get("name") ?? url.searchParams.get("prefix") ?? "";
        if (url.searchParams.get("maxResults") === "1" && !url.searchParams.has("versions") &&
            !url.searchParams.has("softDeleted")) return await event("stage") ?? Response.json({});
        const kind = init.method === "POST" ? "journal" : name.includes("preview-builds") ? "build" : "history";
        const override = await event(kind);
        if (override) return override;
        if (kind === "journal") assert.equal(init.headers.Authorization, "Bearer " + deploymentRequestToken);
        const result = await storage.request(input, {
          ...init, headers: { ...init.headers, Authorization: "Bearer " + accessToken },
        });
        if (kind === "journal") return await event("stored") ?? result;
        return result;
      }
      if (url.pathname.includes("/git/ref/heads/")) {
        return await event("branch") ?? Response.json({
          ref: "refs/heads/" + pr.head.ref, object: { type: "commit", sha: pr.head.sha },
        });
      }
      const name = url.pathname.endsWith("/approvals") ? "approval" :
        url.hostname === "storage.googleapis.com" ? "ledger" :
        url.hostname === "console.neon.tech" ? "neon" :
        url.pathname.startsWith("/v13/deployments/") ? "readback" :
        url.pathname.startsWith("/v9/projects/") ? "project" : "evidence";
      const changed = await event(name);
      if (changed) return changed;
      const response = await options.request(input, init);
      if (name !== "approval") return response;
      const [approval] = await response.json();
      return Response.json([{ ...approval, comment: reviews[0] }]);
    },
  };
  const submit = {
    ...optionsForReview, vercelCreateToken: "stub-create",
    authorizeDeployment: async permission => {
      events.push("authorize");
      return hooks.authorize ? hooks.authorize(permission) : true;
    },
  };
  return { options: optionsForReview, submit, suite, pr, desired, storage,
    reviews, events, posts, hooks, list, key, confirmation };
}
