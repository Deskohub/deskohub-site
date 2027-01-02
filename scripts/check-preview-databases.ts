/**
 * Keeps the number of preview databases down. Neon bills every branch above
 * the plan's allowance by the hour, and the Neon/Vercel integration keeps one
 * for each Git branch that had a preview.
 *
 * 1. Deletes branches that are fully in main and have no open pull request.
 *    `close-merged-pull-requests.ts` covers the ones that have one.
 * 2. Keeps one GitHub issue open while something needs a person: abandoned
 *    branches with unmerged work, databases that outlived their branch, or too
 *    many databases.
 *
 * It only reads from Neon. Run daily by
 * `.github/workflows/check-preview-databases.yml` from a clone of main.
 * `DRY_RUN=1` reports without changing anything.
 */
import {
  connectGitHub,
  createGitHubRequest,
  type GitHub,
  type GitHubAccess,
  isKeptBranch,
  type OpenPullRequest,
  openRepository,
  type Repository,
} from "./close-merged-pull-requests";
import { requireEnv } from "./require-env";

const hour = 60 * 60 * 1000;
const day = 24 * hour;

/** Leaves time to open a pull request, or to push to a new branch. */
const mergedBranchGrace = day;
const abandonedAfter = 7 * day;
/** The integration cleans up only when the next preview deployment starts. */
const leftoverDatabaseGrace = 2 * day;
const databaseLimit = 20;

const previewPrefix = "preview/";

export type Database = {
  readonly name: string;
  readonly createdAt: string;
  /** Production, which every preview database is a branch of. */
  readonly isDefault: boolean;
};

export type AlertIssue = { readonly number: number; readonly body: string };

/** What the check needs besides Git and the pull requests. */
export type Services = {
  readonly listDatabases: () => Promise<readonly Database[]>;
  /** When the branch was last created, pushed to or deleted. */
  readonly lastActivityAt: (branch: string) => Promise<string | undefined>;
  readonly findAlert: () => Promise<AlertIssue | undefined>;
  readonly openAlert: (body: string) => Promise<void>;
  readonly updateAlert: (number: number, body: string) => Promise<void>;
  readonly commentOnAlert: (number: number, body: string) => Promise<void>;
  readonly closeAlert: (number: number) => Promise<void>;
};

type Dependencies = {
  readonly github: Pick<GitHub, "listOpenPullRequests" | "isBranchProtected">;
  readonly repository: Repository;
  readonly services: Services;
  readonly report: (line: string) => void;
  readonly now: () => number;
  readonly dryRun?: boolean;
};

/** Branches an open pull request comes from or is based on. */
const branchesInUse = (pullRequests: readonly OpenPullRequest[]) =>
  new Set(
    pullRequests.flatMap(({ headBranch, baseBranch, isFork }) =>
      isFork ? [baseBranch] : [headBranch, baseBranch]
    )
  );

/** Returns the number of branches it could not finish. */
const deleteMergedBranches = async ({
  github,
  repository,
  services,
  report,
  now,
  dryRun,
}: Dependencies): Promise<number> => {
  const inUse = branchesInUse(await github.listOpenPullRequests());
  let failures = 0;
  for (const [name, sha] of repository.listBranches()) {
    if (isKeptBranch(name) || inUse.has(name)) continue;
    if (repository.mainStatus(sha).kind === "not-in-main") continue;
    const label = `${name} at ${sha.slice(0, 7)}`;
    try {
      const activeAt = await services.lastActivityAt(name);
      if (activeAt === undefined) {
        report(`Kept ${label}: its last activity is unknown`);
        continue;
      }
      if (now() - Date.parse(activeAt) < mergedBranchGrace) {
        report(`Kept ${label}: it changed within the last day`);
        continue;
      }
      if (await github.isBranchProtected(name)) {
        report(`Kept ${label}: the branch is protected`);
        continue;
      }
      // Deleting a branch closes its pull requests, so look again.
      if (branchesInUse(await github.listOpenPullRequests()).has(name)) {
        report(`Kept ${label}: a pull request was just opened`);
        continue;
      }
      if (dryRun) {
        report(`[dry-run] would delete ${label}`);
        continue;
      }
      report(
        repository.deleteBranchAt(name, sha) === "deleted"
          ? `Deleted ${label}: it is fully in main`
          : `Kept ${label}: the branch moved during the check`
      );
    } catch (error) {
      failures += 1;
      report(
        `Failed on ${name}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
  return failures;
};

type Finding = { readonly key: string; readonly line: string };

type Findings = {
  readonly tooMany: readonly Finding[];
  readonly abandoned: readonly Finding[];
  readonly leftover: readonly Finding[];
};

const findProblems = async ({
  github,
  repository,
  services,
  now,
}: Dependencies): Promise<Findings> => {
  const databases = await services.listDatabases();
  const inUse = branchesInUse(await github.listOpenPullRequests());
  const heads = repository.listBranches();
  const abandoned: Finding[] = [];
  const leftover: Finding[] = [];

  for (const { name, createdAt, isDefault } of databases) {
    if (isDefault) continue;
    const branch = name.startsWith(previewPrefix)
      ? name.slice(previewPrefix.length)
      : undefined;
    const sha = branch === undefined ? undefined : heads.get(branch);
    if (branch !== undefined && sha !== undefined) {
      if (isKeptBranch(branch) || inUse.has(branch)) continue;
      if (repository.mainStatus(sha).kind !== "not-in-main") continue;
    }
    const since =
      (branch && (await services.lastActivityAt(branch))) || createdAt;
    const age = now() - Date.parse(since);
    const date = since.slice(0, 10);
    if (sha === undefined) {
      if (age < leftoverDatabaseGrace) continue;
      leftover.push({
        key: `leftover:${name}`,
        line: `\`${name}\`, without a branch since ${date}`,
      });
    } else if (age >= abandonedAfter) {
      abandoned.push({
        key: `abandoned:${branch}`,
        line: `\`${branch}\`, last pushed ${date}`,
      });
    }
  }

  const tooMany =
    databases.length > databaseLimit
      ? [
          {
            key: "too-many",
            line: `Neon has more than ${databaseLimit} databases (${databases.length} now, including production).`,
          },
        ]
      : [];
  return { tooMany, abandoned, leftover };
};

const knownPattern = /<!-- known: (.*) -->/;

const describeFindings = ({ tooMany, abandoned, leftover }: Findings) => {
  const list = (title: string, findings: readonly Finding[], action: string) =>
    findings.length === 0
      ? []
      : [
          `### ${title}`,
          findings.map(({ line }) => `- ${line}`).join("\n"),
          action,
        ];
  const keys = [...tooMany, ...abandoned, ...leftover].map(({ key }) => key);
  return [
    "Preview databases are adding to the Neon bill.",
    ...list(
      "Too many databases",
      tooMany,
      "Each open pull request with a preview has one. Merge or close what is finished."
    ),
    ...list(
      "Abandoned branches with unmerged work",
      abandoned,
      "These have no open pull request. Delete the branch if the work isn't needed, or open a pull request for it."
    ),
    ...list(
      "Databases that outlived their branch",
      leftover,
      "The Neon/Vercel integration should have removed these. Check that its automatic deletion is still on, then delete them in Neon."
    ),
    "This is checked every day. The issue closes itself when nothing is left.",
    // Names may hold characters that would end the comment early.
    `<!-- known: ${keys.map(encodeURIComponent).join(" ")} -->`,
  ].join("\n\n");
};

const updateAlert = async (
  findings: Findings,
  { services, report, dryRun }: Dependencies
) => {
  const all = [
    ...findings.tooMany,
    ...findings.abandoned,
    ...findings.leftover,
  ];
  for (const { line } of all) report(`Needs attention: ${line}`);
  if (all.length === 0) report("Nothing needs attention");
  if (dryRun) return;

  const issue = await services.findAlert();
  if (all.length === 0) {
    if (issue !== undefined) await services.closeAlert(issue.number);
    return;
  }
  const body = describeFindings(findings);
  if (issue === undefined) {
    await services.openAlert(body);
    return;
  }
  const known = new Set(
    (knownPattern.exec(issue.body)?.[1] ?? "")
      .split(" ")
      .map(decodeURIComponent)
  );
  const added = all.filter(({ key }) => !known.has(key));
  // GitHub sends no notification when a description changes. The comment goes
  // first, so a failure repeats it instead of losing it.
  if (added.length > 0) {
    await services.commentOnAlert(
      issue.number,
      `New since the last check:\n\n${added.map(({ line }) => `- ${line}`).join("\n")}`
    );
  }
  if (body !== issue.body) await services.updateAlert(issue.number, body);
};

/** Returns the number of branches it could not finish. */
export const checkPreviewDatabases = async (
  dependencies: Dependencies
): Promise<number> => {
  const failures = await deleteMergedBranches(dependencies);
  await updateAlert(await findProblems(dependencies), dependencies);
  return failures;
};

const alertLabel = "preview-databases";

type NeonPage = {
  readonly branches: readonly {
    readonly name: string;
    readonly created_at: string;
    readonly default: boolean;
  }[];
  readonly pagination?: { readonly next?: string };
};

export const connectServices = ({
  github,
  neon,
  assignee,
}: {
  readonly github: GitHubAccess;
  readonly neon: {
    readonly apiUrl: string;
    readonly projectId: string;
    readonly apiKey: string;
  };
  /** Gets GitHub's notification when the issue opens. */
  readonly assignee: string;
}): Services => {
  const request = createGitHubRequest(github);
  const repo = `/repos/${github.repository}`;

  return {
    listDatabases: async () => {
      const found = new Map<string, Database>();
      let cursor: string | undefined;
      do {
        const query = new URLSearchParams({
          limit: "100",
          sort_by: "name",
          sort_order: "asc",
          ...(cursor === undefined ? {} : { cursor }),
        });
        const response = await fetch(
          `${neon.apiUrl}/projects/${neon.projectId}/branches?${query}`,
          {
            headers: {
              accept: "application/json",
              authorization: `Bearer ${neon.apiKey}`,
            },
            signal: AbortSignal.timeout(30_000),
          }
        );
        if (!response.ok) {
          throw new Error(`Neon answered ${response.status}`);
        }
        const page = (await response.json()) as NeonPage;
        const before = found.size;
        for (const branch of page.branches) {
          found.set(branch.name, {
            name: branch.name,
            createdAt: branch.created_at,
            isDefault: branch.default,
          });
        }
        // Neon may return a cursor with the last page, so stop at no news.
        cursor = found.size > before ? page.pagination?.next : undefined;
      } while (cursor !== undefined);
      return [...found.values()];
    },
    lastActivityAt: async (branch) => {
      const query = new URLSearchParams({
        ref: `refs/heads/${branch}`,
        per_page: "1",
      });
      const [latest] = (await request(
        "GET",
        `${repo}/activity?${query}`
      )) as readonly { readonly timestamp: string }[];
      return latest?.timestamp;
    },
    findAlert: async () => {
      const query = new URLSearchParams({ state: "open", labels: alertLabel });
      const [issue] = (await request(
        "GET",
        `${repo}/issues?${query}`
      )) as readonly {
        readonly number: number;
        readonly body: string | null;
      }[];
      return issue && { number: issue.number, body: issue.body ?? "" };
    },
    openAlert: async (body) => {
      await request("POST", `${repo}/issues`, {
        title: "Preview databases need attention",
        body,
        labels: [alertLabel],
        assignees: [assignee],
      });
    },
    updateAlert: async (number, body) => {
      await request("PATCH", `${repo}/issues/${number}`, { body });
    },
    commentOnAlert: async (number, body) => {
      await request("POST", `${repo}/issues/${number}/comments`, { body });
    },
    closeAlert: async (number) => {
      await request("PATCH", `${repo}/issues/${number}`, { state: "closed" });
    },
  };
};

if (import.meta.main) {
  const github = {
    apiUrl: process.env.GITHUB_API_URL ?? "https://api.github.com",
    repository: requireEnv("GITHUB_REPOSITORY"),
    token: requireEnv("GH_TOKEN"),
  };
  const failures = await checkPreviewDatabases({
    github: connectGitHub(github),
    repository: openRepository(process.cwd()),
    services: connectServices({
      github,
      neon: {
        apiUrl: "https://console.neon.tech/api/v2",
        projectId: requireEnv("NEON_PROJECT_ID"),
        apiKey: requireEnv("NEON_API_KEY"),
      },
      assignee: requireEnv("ALERT_ASSIGNEE"),
    }),
    report: (line) => process.stdout.write(`${line}\n`),
    now: Date.now,
    dryRun: process.env.DRY_RUN === "1",
  });
  if (failures > 0) process.exitCode = 1;
}
