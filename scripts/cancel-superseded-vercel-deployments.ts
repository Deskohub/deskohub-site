/**
 * Cancels superseded preview deployments on Vercel for a branch push.
 *
 * When a new commit is pushed to a non-production branch, any `QUEUED` or
 * `BUILDING` preview deployment for that branch pointing at an older commit
 * (or an older duplicate deployment of the same commit on the same project)
 * is cancelled so the build queue stays focused on the branch head.
 *
 * Run by `.github/workflows/cancel-superseded-vercel-deployments.yml`.
 * `DRY_RUN=1` reports the deployments that would be cancelled without calling
 * Vercel's cancel endpoint.
 */

const vercelApiOrigin = "https://api.vercel.com";

export type ActiveDeployment = {
  readonly id: string;
  readonly projectId: string;
  readonly name: string;
  readonly created: number;
  readonly state: string;
  readonly target: string | null;
  readonly ref: string | undefined;
  readonly sha: string | undefined;
};

/**
 * Picks active preview deployments on `branch` that are superseded by `headSha`
 * (either an older commit, or an older duplicate of `headSha` on the same project).
 */
export const selectSupersededDeployments = (
  deployments: readonly ActiveDeployment[],
  {
    branch,
    headSha,
  }: {
    readonly branch: string;
    readonly headSha: string;
  }
): readonly ActiveDeployment[] => {
  const candidates = deployments.filter(
    (deployment) =>
      deployment.target !== "production" &&
      deployment.ref === branch &&
      (deployment.state === "QUEUED" || deployment.state === "BUILDING")
  );

  const superseded: ActiveDeployment[] = [];
  const headByProject = new Map<string, ActiveDeployment[]>();

  for (const deployment of candidates) {
    if (deployment.sha !== undefined && deployment.sha !== headSha) {
      superseded.push(deployment);
      continue;
    }
    if (deployment.sha === headSha) {
      const list = headByProject.get(deployment.projectId) ?? [];
      list.push(deployment);
      headByProject.set(deployment.projectId, list);
    }
  }

  for (const group of headByProject.values()) {
    if (group.length <= 1) continue;
    const sorted = [...group].sort((left, right) => right.created - left.created);
    superseded.push(...sorted.slice(1));
  }

  return superseded.sort((left, right) => left.created - right.created);
};

type VercelDeployment = {
  uid?: string;
  id?: string;
  projectId?: string;
  name?: string;
  created?: number;
  createdAt?: number;
  readyState?: string;
  state?: string;
  target?: string | null;
  meta?: {
    githubCommitRef?: string;
    githubCommitSha?: string;
  };
};

type DeploymentList = {
  deployments: VercelDeployment[];
};

const summarize = (deployment: VercelDeployment): ActiveDeployment => {
  const id = deployment.uid ?? deployment.id;
  const created = deployment.created ?? deployment.createdAt;
  if (!id || created === undefined || !deployment.projectId) {
    throw new Error("Vercel returned a deployment without an id, project, or time");
  }
  return {
    id,
    projectId: deployment.projectId,
    name: deployment.name ?? deployment.projectId,
    created,
    state: deployment.readyState ?? deployment.state ?? "UNKNOWN",
    target: deployment.target ?? null,
    ref: deployment.meta?.githubCommitRef,
    sha: deployment.meta?.githubCommitSha,
  };
};

const requireEnv = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const report = (line: string) => process.stdout.write(`${line}\n`);

const vercelApi = async (
  path: string,
  token: string,
  method: "GET" | "PATCH" = "GET"
): Promise<unknown> => {
  const response = await fetch(`${vercelApiOrigin}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    throw new Error(
      `Vercel API ${method} ${path.split("?")[0]} failed with ${response.status}`
    );
  }
  return response.json();
};

const main = async () => {
  const token = requireEnv("VERCEL_TOKEN");
  const teamId = requireEnv("VERCEL_TEAM_ID");
  const branch = requireEnv("BRANCH_REF");
  const headSha = requireEnv("HEAD_SHA");
  const dryRun = process.env.DRY_RUN === "1";

  const query = new URLSearchParams({
    teamId,
    branch,
    state: "QUEUED,BUILDING",
    limit: "100",
  });
  const list = (await vercelApi(
    `/v6/deployments?${query}`,
    token
  )) as DeploymentList;
  const superseded = selectSupersededDeployments(
    list.deployments.map(summarize),
    { branch, headSha }
  );

  if (superseded.length === 0) {
    report(`No superseded preview deployments for ${branch} (${headSha.slice(0, 7)})`);
    return;
  }

  for (const deployment of superseded) {
    const label = `${deployment.id} (${deployment.name} ${deployment.state} ${deployment.sha?.slice(0, 7) ?? "no-sha"})`;
    if (dryRun) {
      report(`[dry-run] would cancel ${label}`);
      continue;
    }
    try {
      await vercelApi(
        `/v12/deployments/${encodeURIComponent(deployment.id)}/cancel?teamId=${encodeURIComponent(teamId)}`,
        token,
        "PATCH"
      );
      report(`Cancelled ${label}`);
    } catch (error) {
      report(
        `Skipped ${label}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
};

if (import.meta.main) await main();
