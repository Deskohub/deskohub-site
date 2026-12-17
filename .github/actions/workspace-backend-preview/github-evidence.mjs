import { fail, isObject, parseJson, readBounded } from "./inventory-evidence.mjs";
import { fromRepository } from "./target.mjs";

const repositoryApi = "https://api.github.com/repos/Deskohub/deskohub-site/";
const maxBodyBytes = 1024 * 1024;
const requestTimeoutMs = 15_000;

/** One guarded GET: the body as JSON and whether GitHub supplies pagination links. */
export const readGitHubEvidence = async (request, githubToken, path) => {
  const url = new URL(path, repositoryApi).href;
  if (!url.startsWith(repositoryApi)) return fail("request");
  let response;
  try {
    response = await request(url, {
      method: "GET",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${githubToken}`,
        "User-Agent": "Deskohub-Workspace-Preview",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      redirect: "error",
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
  } catch {
    return fail("request");
  }
  if (!(response instanceof Response) || response.redirected || response.status !== 200 ||
      (response.url !== "" && response.url !== url)) {
    await response?.body?.cancel?.().catch(() => {});
    return fail("status");
  }
  const paginated = response.headers.has("link");
  const body = parseJson(await readBounded(response, maxBodyBytes, "body"), "body");
  return { body, paginated };
};

const activeStatuses = new Set(["queued", "in_progress", "waiting", "requested", "pending"]);
const conclusions = new Set([
  "success",
  "failure",
  "cancelled",
  "timed_out",
  "neutral",
  "skipped",
  "stale",
  "action_required",
  "startup_failure",
]);

/** The run's state when it is the claimed run of the trusted workflow, else undefined. */
export const protectedDispatchState = (run, claim, workflowPath) => {
  if (
    !isObject(run) ||
    !Number.isSafeInteger(run.id) ||
    String(run.id) !== claim.run_id ||
    !Number.isSafeInteger(run.run_attempt) ||
    String(run.run_attempt) !== claim.run_attempt ||
    !Number.isSafeInteger(run.workflow_id) ||
    String(run.workflow_id) !== claim.workflow_id ||
    typeof run.path !== "string" ||
    !workflowPath.test(run.path) ||
    run.event !== "workflow_dispatch" ||
    run.head_branch !== "main" ||
    run.head_sha !== claim.workflow_sha ||
    !fromRepository(run.repository) ||
    !fromRepository(run.head_repository)
  ) return undefined;
  if (activeStatuses.has(run.status) && run.conclusion === null) return "active";
  if (run.status === "completed" && conclusions.has(run.conclusion)) return `completed:${run.conclusion}`;
  return undefined;
};
