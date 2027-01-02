/**
 * Closes open pull requests whose commits all reached main through another
 * pull request, and deletes their branches.
 *
 * GitHub's own "delete branch on merge" covers only the pull requests it marks
 * as merged. Stacked ones that ship through a combined release stay open, and
 * the Neon/Vercel integration keeps a preview database for each branch.
 *
 * Run by `.github/workflows/close-merged-pull-requests.yml` from a clone of
 * main. It reads commits only from main's own history, so it never fetches or
 * runs code from a pull request. `DRY_RUN=1` reports without changing anything.
 */
import { spawnSync } from "node:child_process";
import { requireEnv } from "./require-env";

const mainBranch = "main";
const mainRef = `refs/remotes/origin/${mainBranch}`;

/** `e2e/nightly` is long-lived and normally fully in main. */
export const isKeptBranch = (branch: string) =>
  branch === mainBranch ||
  branch === "e2e/nightly" ||
  branch.startsWith("release-please--");

export type OpenPullRequest = {
  readonly number: number;
  readonly headBranch: string;
  readonly headSha: string;
  readonly baseBranch: string;
  readonly isFork: boolean;
  readonly createdAt: string;
  readonly commitCount: number;
  readonly lastForcePushAt: string | undefined;
};

/** How a commit relates to main. */
export type MainStatus =
  | { readonly kind: "not-in-main" }
  /** main itself once pointed at it, so it holds no work of its own. */
  | { readonly kind: "main-commit" }
  | {
      readonly kind: "merged";
      readonly mergeSha: string;
      readonly mergedAt: string;
    };

export type MergedBranch = {
  readonly name: string;
  readonly headSha: string;
  readonly mergeSha: string;
  readonly pullRequests: readonly OpenPullRequest[];
  /** Open pull requests to point at main before the branch goes. */
  readonly dependents: readonly OpenPullRequest[];
};

export type GitHub = {
  readonly listOpenPullRequests: () => Promise<readonly OpenPullRequest[]>;
  readonly isBranchProtected: (branch: string) => Promise<boolean>;
  readonly findMergedPullRequest: (
    mergeSha: string
  ) => Promise<number | undefined>;
  readonly retargetToMain: (number: number) => Promise<void>;
  readonly close: (number: number) => Promise<void>;
  readonly comment: (number: number, body: string) => Promise<void>;
};

export type Repository = {
  /** Every branch on the remote now, with the commit it points at. */
  readonly listBranches: () => ReadonlyMap<string, string>;
  readonly mainStatus: (sha: string) => MainStatus;
  /** Deletes the branch only while it still points at `sha`. */
  readonly deleteBranchAt: (branch: string, sha: string) => "deleted" | "moved";
};

/**
 * The merge that brought a pull request's own work into main. A pull request
 * opened, or force-pushed, after that merge only points at commits main
 * already had, so nothing of it was merged.
 */
const findMergeOf = (
  pullRequest: OpenPullRequest,
  status: MainStatus
): string | undefined => {
  if (status.kind !== "merged" || pullRequest.commitCount === 0) return;
  const mergedAt = Date.parse(status.mergedAt);
  const isAfterMerge = (time: string) => Date.parse(time) >= mergedAt;
  if (isAfterMerge(pullRequest.createdAt)) return;
  if (
    pullRequest.lastForcePushAt !== undefined &&
    isAfterMerge(pullRequest.lastForcePushAt)
  ) {
    return;
  }
  return status.mergeSha;
};

/**
 * Picks the branches that can go now. A branch waits while an open pull
 * request based on it is itself fully in main: GitHub refuses to retarget one
 * without new commits. Stacks therefore empty from the top down.
 */
export const selectMergedBranches = (
  pullRequests: readonly OpenPullRequest[],
  mainStatus: (sha: string) => MainStatus
): readonly MergedBranch[] => {
  const byBranch = Map.groupBy(
    pullRequests.filter((pullRequest) => !pullRequest.isFork),
    (pullRequest) => pullRequest.headBranch
  );

  const selected: MergedBranch[] = [];
  for (const [name, own] of byBranch) {
    const [first] = own;
    if (first === undefined || isKeptBranch(name)) continue;
    const { headSha } = first;
    const status = mainStatus(headSha);
    const mergeSha = findMergeOf(first, status);
    if (mergeSha === undefined) continue;
    if (
      !own.every(
        (pullRequest) =>
          pullRequest.headSha === headSha &&
          findMergeOf(pullRequest, status) !== undefined
      )
    ) {
      continue;
    }
    const dependents = pullRequests.filter(
      (pullRequest) => pullRequest.baseBranch === name
    );
    if (
      dependents.some(
        (dependent) => mainStatus(dependent.headSha).kind !== "not-in-main"
      )
    ) {
      continue;
    }
    selected.push({ name, headSha, mergeSha, pullRequests: own, dependents });
  }
  return selected;
};

/** Returns the number of branches it could not finish. */
export const closeMergedPullRequests = async ({
  github,
  repository,
  report,
  dryRun = false,
}: {
  readonly github: GitHub;
  readonly repository: Repository;
  readonly report: (line: string) => void;
  readonly dryRun?: boolean;
}): Promise<number> => {
  const attempted = new Set<string>();
  const closed = new Set<number>();
  let failures = 0;

  const cleanUp = async (branch: MergedBranch) => {
    const numbers = branch.pullRequests.map(({ number }) => `#${number}`);
    const label = `${branch.name} at ${branch.headSha.slice(0, 7)} (${numbers.join(", ")})`;
    if (await github.isBranchProtected(branch.name)) {
      report(`Kept ${label}: the branch is protected`);
      return;
    }

    for (const { number } of branch.dependents) {
      if (!dryRun) await github.retargetToMain(number);
      report(
        `${dryRun ? "[dry-run] would point" : "Pointed"} #${number} at main`
      );
    }

    // The branch goes before its pull requests are closed. If someone pushed
    // since the check, the deletion is refused and the pull requests stay open.
    if (
      !dryRun &&
      repository.deleteBranchAt(branch.name, branch.headSha) === "moved"
    ) {
      report(`Kept ${label}: the branch moved during the check`);
      return;
    }
    report(`${dryRun ? "[dry-run] would delete" : "Deleted"} ${label}`);

    for (const { number } of branch.pullRequests) {
      if (!dryRun) await github.close(number);
      closed.add(number);
    }
    if (dryRun) return;

    const merged = await github
      .findMergedPullRequest(branch.mergeSha)
      .catch(() => undefined);
    const through = merged === undefined ? "" : ` through #${merged}`;
    for (const { number } of branch.pullRequests) {
      await github.comment(
        number,
        `All commits in this pull request are already on \`main\`${through}. Its branch was deleted so its preview database can be removed.`
      );
    }
  };

  // Every step starts from a fresh list, so it sees new pushes, new pull
  // requests and the effect of the previous step.
  while (true) {
    const open = (await github.listOpenPullRequests()).filter(
      ({ number }) => !closed.has(number)
    );
    const next = selectMergedBranches(open, repository.mainStatus).find(
      ({ name }) => !attempted.has(name)
    );
    if (next === undefined) break;
    attempted.add(next.name);
    try {
      await cleanUp(next);
    } catch (error) {
      failures += 1;
      report(
        `Failed on ${next.name}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
  if (attempted.size === 0) report("No open pull request is fully in main");
  return failures;
};

export const openRepository = (directory: string): Repository => {
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, {
      cwd: directory,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    return result;
  };
  const read = (...args: string[]) => {
    const { status, stdout, stderr } = git(...args);
    if (status !== 0)
      throw new Error(`git ${args[0]} failed: ${stderr.trim()}`);
    return stdout.trim();
  };
  const lines = (output: string) => (output === "" ? [] : output.split("\n"));

  // main's own line of commits, newest first: one merge per pull request.
  const mainLine = lines(read("rev-list", "--first-parent", mainRef));
  const mainCommits = new Set(lines(read("rev-list", mainRef)));

  return {
    listBranches: () =>
      new Map(
        lines(read("ls-remote", "--heads", "origin")).map((line) => {
          const [sha = "", ref = ""] = line.split("\t");
          return [ref.replace("refs/heads/", ""), sha];
        })
      ),
    mainStatus: (sha) => {
      if (!mainCommits.has(sha)) return { kind: "not-in-main" };
      if (mainLine.includes(sha)) return { kind: "main-commit" };
      const descendants = new Set(
        lines(read("rev-list", "--ancestry-path", `${sha}..${mainRef}`))
      );
      const mergeSha = mainLine.findLast((commit) => descendants.has(commit));
      if (mergeSha === undefined) throw new Error(`No merge found for ${sha}`);
      return {
        kind: "merged",
        mergeSha,
        mergedAt: read("show", "--no-patch", "--format=%cI", mergeSha),
      };
    },
    deleteBranchAt: (branch, sha) => {
      const ref = `refs/heads/${branch}`;
      const push = git(
        "push",
        `--force-with-lease=${ref}:${sha}`,
        "origin",
        `:${ref}`
      );
      if (push.status === 0) return "deleted";
      const current = read("ls-remote", "origin", ref).split("\t")[0];
      if (current !== sha) return "moved";
      throw new Error(`git push failed: ${push.stderr.trim()}`);
    },
  };
};

const openPullRequestsQuery = `
query ($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 100, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        headRefName
        headRefOid
        baseRefName
        isCrossRepository
        createdAt
        commits { totalCount }
        timelineItems(last: 1, itemTypes: HEAD_REF_FORCE_PUSHED_EVENT) {
          nodes { ... on HeadRefForcePushedEvent { createdAt } }
        }
      }
    }
  }
}`;

type OpenPullRequestsPage = {
  readonly errors?: readonly { readonly message: string }[];
  readonly data?: {
    readonly repository: {
      readonly pullRequests: {
        readonly pageInfo: {
          readonly hasNextPage: boolean;
          readonly endCursor: string | null;
        };
        readonly nodes: readonly {
          readonly number: number;
          readonly headRefName: string;
          readonly headRefOid: string;
          readonly baseRefName: string;
          readonly isCrossRepository: boolean;
          readonly createdAt: string;
          readonly commits: { readonly totalCount: number };
          readonly timelineItems: {
            readonly nodes: readonly { readonly createdAt: string }[];
          };
        }[];
      };
    };
  };
};

export type GitHubAccess = {
  readonly apiUrl: string;
  /** As `owner/name`. */
  readonly repository: string;
  readonly token: string;
};

export const createGitHubRequest =
  ({ apiUrl, token }: GitHubAccess) =>
  async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${apiUrl}${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "user-agent": "deskohub-branch-cleanup",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      throw new Error(
        `GitHub ${method} ${path} failed with ${response.status}: ${(await response.text()).slice(0, 300)}`
      );
    }
    return response.json();
  };

export const connectGitHub = (access: GitHubAccess): GitHub => {
  const { repository: slug } = access;
  const [owner, name] = slug.split("/");
  const request = createGitHubRequest(access);
  const repo = `/repos/${slug}`;

  return {
    listOpenPullRequests: async () => {
      const found: OpenPullRequest[] = [];
      let cursor: string | null = null;
      do {
        const page = (await request("POST", "/graphql", {
          query: openPullRequestsQuery,
          variables: { owner, name, cursor },
        })) as OpenPullRequestsPage;
        // GraphQL reports failures with status 200, possibly beside partial data.
        if (page.errors !== undefined || page.data === undefined) {
          throw new Error(
            `Could not list the open pull requests: ${page.errors?.[0]?.message}`
          );
        }
        const { nodes, pageInfo } = page.data.repository.pullRequests;
        for (const node of nodes) {
          found.push({
            number: node.number,
            headBranch: node.headRefName,
            headSha: node.headRefOid,
            baseBranch: node.baseRefName,
            isFork: node.isCrossRepository,
            createdAt: node.createdAt,
            commitCount: node.commits.totalCount,
            lastForcePushAt: node.timelineItems.nodes[0]?.createdAt,
          });
        }
        cursor = pageInfo.hasNextPage ? pageInfo.endCursor : null;
      } while (cursor !== null);
      return found;
    },
    isBranchProtected: async (branch) => {
      const { protected: isProtected } = (await request(
        "GET",
        `${repo}/branches/${encodeURIComponent(branch)}`
      )) as { readonly protected: boolean };
      return isProtected;
    },
    findMergedPullRequest: async (mergeSha) => {
      const candidates = (await request(
        "GET",
        `${repo}/commits/${mergeSha}/pulls`
      )) as readonly {
        readonly number: number;
        readonly merge_commit_sha: string | null;
        readonly merged_at: string | null;
      }[];
      return candidates.find(
        (candidate) =>
          candidate.merged_at !== null &&
          candidate.merge_commit_sha === mergeSha
      )?.number;
    },
    retargetToMain: async (number) => {
      await request("PATCH", `${repo}/pulls/${number}`, { base: mainBranch });
    },
    close: async (number) => {
      await request("PATCH", `${repo}/pulls/${number}`, { state: "closed" });
    },
    comment: async (number, body) => {
      await request("POST", `${repo}/issues/${number}/comments`, { body });
    },
  };
};

if (import.meta.main) {
  const failures = await closeMergedPullRequests({
    github: connectGitHub({
      apiUrl: process.env.GITHUB_API_URL ?? "https://api.github.com",
      repository: requireEnv("GITHUB_REPOSITORY"),
      token: requireEnv("GH_TOKEN"),
    }),
    repository: openRepository(process.cwd()),
    report: (line) => process.stdout.write(`${line}\n`),
    dryRun: process.env.DRY_RUN === "1",
  });
  if (failures > 0) process.exitCode = 1;
}
