import { fail, parseJson, readBounded } from "./inventory-evidence.mjs";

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
  if (!(response instanceof Response) || response.redirected || response.status !== 200) {
    await response?.body?.cancel?.().catch(() => {});
    return fail("status");
  }
  const paginated = response.headers.has("link");
  const body = parseJson(await readBounded(response, maxBodyBytes, "body"), "body");
  return { body, paginated };
};
