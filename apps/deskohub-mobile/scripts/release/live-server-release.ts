// Finds the commit of the server release that is confirmed live in production.
//
// The proof is the release's own: deploy-workspace-production.yml's `cutover`
// job succeeds only after every provider it deploys served the release, every check
// passed and that was recorded. A release that failed, was rolled back, was
// replaced or could not record its checks has no successful `cutover` job.

import { Schema } from "effect";

export const serverReleaseWorkflow = "deploy-workspace-production.yml";
export const serverReleaseWorkflowPath = `.github/workflows/${serverReleaseWorkflow}`;
/** The job whose success confirms that a release is live. */
export const serverReleaseConfirmJob = "cutover";

const WorkflowRuns = Schema.Struct({
  workflow_runs: Schema.Array(
    Schema.Struct({
      id: Schema.Finite,
      head_sha: Schema.String,
      updated_at: Schema.String,
      head_repository: Schema.Struct({ full_name: Schema.String }),
    })
  ),
});

const WorkflowJobs = Schema.Struct({
  jobs: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      conclusion: Schema.NullOr(Schema.String),
      completed_at: Schema.NullOr(Schema.String),
    })
  ),
});

export interface GitHubActionsApi {
  /** Such as `https://api.github.com`. */
  readonly url: string;
  /** `owner/name`. */
  readonly repository: string;
  readonly token: string;
}

export interface LiveServerRelease {
  readonly commit: string;
  readonly runId: number;
  readonly confirmedAt: string;
}

/**
 * The release confirmed last, or `undefined` when no recent run was. Order is
 * by confirmation, not by run: rerunning an older release puts its commit
 * back in production.
 */
export const findLiveServerRelease = async (
  api: GitHubActionsApi
): Promise<LiveServerRelease | undefined> => {
  const { workflow_runs } = Schema.decodeUnknownSync(WorkflowRuns)(
    await readActions(
      api,
      `workflows/${serverReleaseWorkflow}/runs?branch=main&per_page=100`
    )
  );
  // A fork's branch can be called main too.
  const runs = workflow_runs
    .filter(
      ({ head_repository }) => head_repository.full_name === api.repository
    )
    .toSorted((a, b) => timeOf(b.updated_at) - timeOf(a.updated_at));

  let live: LiveServerRelease | undefined;
  for (const run of runs) {
    // A run last touched before the best confirmation can't hold a later one.
    if (live && timeOf(run.updated_at) <= timeOf(live.confirmedAt)) break;
    const confirmedAt = await readConfirmation(api, run.id);
    if (
      confirmedAt !== undefined &&
      (!live || timeOf(confirmedAt) > timeOf(live.confirmedAt))
    ) {
      live = { commit: run.head_sha, runId: run.id, confirmedAt };
    }
  }
  return live;
};

/** When a run's latest confirmed attempt was confirmed. */
const readConfirmation = async (api: GitHubActionsApi, runId: number) => {
  const { jobs } = Schema.decodeUnknownSync(WorkflowJobs)(
    await readActions(api, `runs/${runId}/jobs?filter=all&per_page=100`)
  );
  return jobs
    .flatMap(({ name, conclusion, completed_at }) =>
      name === serverReleaseConfirmJob &&
      conclusion === "success" &&
      completed_at !== null
        ? [completed_at]
        : []
    )
    .toSorted((a, b) => timeOf(a) - timeOf(b))
    .at(-1);
};

const timeOf = (timestamp: string) => Date.parse(timestamp);

const readActions = async (
  { url, repository, token }: GitHubActionsApi,
  path: string
): Promise<unknown> => {
  const response = await fetch(`${url}/repos/${repository}/actions/${path}`, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(`GitHub answered ${path} with HTTP ${response.status}`);
  }
  return await response.json();
};
