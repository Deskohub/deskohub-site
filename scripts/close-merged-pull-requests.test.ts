import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeMergedPullRequests,
  connectGitHub,
  type GitHub,
  type OpenPullRequest,
  openRepository,
} from "./close-merged-pull-requests";

// These tests run against a real origin and clone, so ancestry and the
// deletion lease are git's own. Only GitHub's API is a stand-in.
let root: string;
let origin: string;
let clone: string;
let clock: number;
let emptyTree: string;

/** Every commit gets the next minute, so times order as events do. */
const tick = () => {
  clock += 60_000;
  return new Date(clock).toISOString();
};

const git = (directory: string, ...args: string[]) => {
  const date = tick();
  const result = spawnSync("git", args, {
    cwd: directory,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test",
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test",
      GIT_COMMITTER_DATE: date,
    },
  });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
};

/** The branches in the origin. Commits are written there directly. */
const heads = new Map<string, string>();

const head = (branch: string) => {
  const sha = heads.get(branch);
  if (sha === undefined) throw new Error(`No branch ${branch}`);
  return sha;
};

const setBranch = (branch: string, sha: string) => {
  git(origin, "update-ref", `refs/heads/${branch}`, sha);
  heads.set(branch, sha);
  return sha;
};

const commitTree = (message: string, parents: readonly string[]) =>
  git(
    origin,
    "commit-tree",
    emptyTree,
    "-m",
    message,
    ...parents.flatMap((parent) => ["-p", parent])
  );

/** Adds one commit on `branch`, starting it at `from` if given. */
const commit = (branch: string, from = branch) =>
  setBranch(branch, commitTree(`Work on ${branch}`, [head(from)]));

const mergeToMain = (branch: string) =>
  setBranch(
    "main",
    commitTree(`Merge ${branch}`, [head("main"), head(branch)])
  );

const remoteBranches = () =>
  git(origin, "for-each-ref", "--format=%(refname:short)", "refs/heads").split(
    "\n"
  );

beforeEach(async () => {
  clock = Date.parse("2026-12-01T00:00:00Z");
  root = await mkdtemp(join(tmpdir(), "close-merged-"));
  origin = join(root, "origin.git");
  clone = join(root, "clone");
  git(root, "init", "--bare", "--template=", "-b", "main", origin);
  emptyTree = git(origin, "hash-object", "-w", "-t", "tree", "/dev/null");
  heads.clear();
  setBranch("main", commitTree("Start", []));
  git(root, "clone", "--template=", "--no-checkout", origin, clone);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

class FakeGitHub implements GitHub {
  readonly open = new Map<number, OpenPullRequest>();
  readonly comments = new Map<number, string>();
  readonly protectedBranches = new Set<string>();
  readonly mergedPullRequests = new Map<string, number>();
  beforeRetarget: (number: number) => void = () => {};
  beforeProtectionCheck: (branch: string) => void = () => {};

  /** Opens a pull request now, at the branch's current head. */
  openPullRequest(
    number: number,
    headBranch: string,
    baseBranch: string,
    overrides: Partial<OpenPullRequest> = {}
  ) {
    this.open.set(number, {
      number,
      headBranch,
      headSha: head(headBranch),
      baseBranch,
      isFork: false,
      createdAt: tick(),
      commitCount: 1,
      lastForcePushAt: undefined,
      ...overrides,
    });
  }
  listOpenPullRequests = async () => [...this.open.values()];
  isBranchProtected = async (branch: string) => {
    this.beforeProtectionCheck(branch);
    return this.protectedBranches.has(branch);
  };
  findMergedPullRequest = async (sha: string) =>
    this.mergedPullRequests.get(sha);
  retargetToMain = async (number: number) => {
    this.beforeRetarget(number);
    const pullRequest = this.open.get(number);
    if (pullRequest === undefined) throw new Error(`#${number} is not open`);
    this.open.set(number, { ...pullRequest, baseBranch: "main" });
  };
  close = async (number: number) => {
    this.open.delete(number);
  };
  comment = async (number: number, body: string) => {
    this.comments.set(number, body);
  };
}

const run = async (github: GitHub, dryRun = false) => {
  const reports: string[] = [];
  git(clone, "fetch", "origin");
  const failures = await closeMergedPullRequests({
    github,
    repository: openRepository(clone),
    report: (line) => reports.push(line),
    dryRun,
  });
  return { failures, reports };
};

describe("closeMergedPullRequests", () => {
  test("closes a whole stack shipped through a release and names the release", async () => {
    const github = new FakeGitHub();
    commit("one", "main");
    github.openPullRequest(1, "one", "main");
    commit("two", "one");
    github.openPullRequest(2, "two", "one");
    commit("three", "two");
    github.openPullRequest(3, "three", "two");
    commit("release", "three");
    const releaseMerge = mergeToMain("release");
    github.mergedPullRequests.set(releaseMerge, 9);
    // Later work must not be named as the merge that brought them in.
    commit("later", "main");
    mergeToMain("later");

    expect((await run(github)).failures).toBe(0);
    expect([...github.open.keys()]).toEqual([]);
    expect(remoteBranches()).toEqual(["later", "main", "release"]);
    for (const number of [1, 2, 3]) {
      expect(github.comments.get(number)).toContain("#9");
    }
  });

  test("still closes when the merging pull request can't be determined", async () => {
    const github = new FakeGitHub();
    commit("one", "main");
    github.openPullRequest(1, "one", "main");
    mergeToMain("one");
    github.findMergedPullRequest = async () => {
      throw new Error("GitHub is down");
    };

    expect((await run(github)).failures).toBe(0);
    expect(github.open.size).toBe(0);
    expect(github.comments.get(1)).not.toContain("#");
  });

  test("keeps a pull request with an unmerged commit", async () => {
    const github = new FakeGitHub();
    commit("one", "main");
    mergeToMain("one");
    commit("one");
    github.openPullRequest(1, "one", "main", {
      createdAt: "2026-11-01T00:00:00Z",
    });

    await run(github);
    expect([...github.open.keys()]).toEqual([1]);
    expect(remoteBranches()).toContain("one");
  });

  test("points unmerged pull requests, forks included, at main before their base goes", async () => {
    const github = new FakeGitHub();
    commit("one", "main");
    github.openPullRequest(1, "one", "main");
    commit("two", "one");
    github.openPullRequest(2, "two", "one");
    commit("fork-work", "one");
    github.openPullRequest(3, "fork-work", "one", { isFork: true });
    mergeToMain("one");
    const baseAtRetarget: boolean[] = [];
    github.beforeRetarget = () =>
      baseAtRetarget.push(remoteBranches().includes("one"));

    expect((await run(github)).failures).toBe(0);
    expect(baseAtRetarget).toEqual([true, true]);
    expect(github.open.get(2)?.baseBranch).toBe("main");
    expect(github.open.get(3)?.baseBranch).toBe("main");
    expect(remoteBranches()).not.toContain("one");
    expect(remoteBranches()).toContain("two");
  });

  test("keeps the branch when a pull request based on it can't be retargeted", async () => {
    const github = new FakeGitHub();
    commit("one", "main");
    github.openPullRequest(1, "one", "main");
    commit("two", "one");
    github.openPullRequest(2, "two", "one");
    mergeToMain("one");
    commit("other", "main");
    github.openPullRequest(4, "other", "main");
    mergeToMain("other");
    github.beforeRetarget = () => {
      throw new Error("refused");
    };

    expect((await run(github)).failures).toBe(1);
    // The failure doesn't stop the other branch.
    expect([...github.open.keys()]).toEqual([1, 2]);
    expect(remoteBranches()).toEqual(["main", "one", "two"]);
  });

  describe("keeps pull requests that merged nothing of their own", () => {
    test("a branch just created from main", async () => {
      const github = new FakeGitHub();
      setBranch("fresh", head("main"));
      github.openPullRequest(1, "fresh", "old-release", {
        createdAt: "2026-11-01T00:00:00Z",
      });
      commit("other", "main");
      mergeToMain("other");

      await run(github);
      expect([...github.open.keys()]).toEqual([1]);
      expect(remoteBranches()).toContain("fresh");
    });

    test("a pull request without commits", async () => {
      const github = new FakeGitHub();
      commit("one", "main");
      github.openPullRequest(1, "one", "main", { commitCount: 0 });
      mergeToMain("one");

      await run(github);
      expect([...github.open.keys()]).toEqual([1]);
    });

    test("a pull request opened after its commits reached main", async () => {
      const github = new FakeGitHub();
      commit("one", "main");
      mergeToMain("one");
      setBranch("fresh", head("one"));
      github.openPullRequest(1, "fresh", "old-release");

      await run(github);
      expect([...github.open.keys()]).toEqual([1]);
      expect(remoteBranches()).toContain("fresh");
    });

    test("a branch force-pushed to merged work after that merge", async () => {
      const github = new FakeGitHub();
      commit("one", "main");
      github.openPullRequest(1, "one", "old-release");
      mergeToMain("one");
      const pullRequest = github.open.get(1);
      if (pullRequest === undefined) throw new Error("not open");
      github.open.set(1, { ...pullRequest, lastForcePushAt: tick() });

      await run(github);
      expect([...github.open.keys()]).toEqual([1]);
    });
  });

  test("keeps a branch that still has another pull request to keep", async () => {
    const github = new FakeGitHub();
    commit("one", "main");
    github.openPullRequest(1, "one", "main");
    mergeToMain("one");
    github.openPullRequest(2, "one", "old-release");

    await run(github);
    expect([...github.open.keys()]).toEqual([1, 2]);
    expect(remoteBranches()).toContain("one");
  });

  test("keeps the base of a merged pull request that stays open", async () => {
    const github = new FakeGitHub();
    commit("one", "main");
    github.openPullRequest(1, "one", "main");
    commit("two", "one");
    mergeToMain("two");
    // Opened after the merge, so it stays, and GitHub can't retarget it.
    github.openPullRequest(2, "two", "one");

    expect((await run(github)).failures).toBe(0);
    expect([...github.open.keys()]).toEqual([1, 2]);
    expect(remoteBranches()).toContain("one");
  });

  test("keeps a branch pushed to between the check and the deletion", async () => {
    const github = new FakeGitHub();
    commit("one", "main");
    github.openPullRequest(1, "one", "main");
    mergeToMain("one");
    let pushed = "";
    github.beforeProtectionCheck = () => {
      pushed = commit("one");
    };

    expect((await run(github)).failures).toBe(0);
    expect([...github.open.keys()]).toEqual([1]);
    expect(github.comments.size).toBe(0);
    expect(git(origin, "rev-parse", "one")).toBe(pushed);
  });

  test("never touches forks, protected, nightly or release-please branches", async () => {
    const github = new FakeGitHub();
    const names = [
      "from-fork",
      "guarded",
      "e2e/nightly",
      "release-please--branches--main--components--dhw",
    ];
    github.protectedBranches.add("guarded");
    for (const [index, name] of names.entries()) {
      commit(name, "main");
      github.openPullRequest(index + 1, name, "main", {
        isFork: name === "from-fork",
      });
      mergeToMain(name);
    }

    expect((await run(github)).failures).toBe(0);
    expect(github.open.size).toBe(names.length);
    expect(remoteBranches()).toEqual(expect.arrayContaining(names));
  });

  test("a dry run reports the whole stack and changes nothing", async () => {
    const github = new FakeGitHub();
    commit("one", "main");
    github.openPullRequest(1, "one", "main");
    commit("two", "one");
    github.openPullRequest(2, "two", "one");
    mergeToMain("two");

    const { reports } = await run(github, true);
    expect(reports.join("\n")).toContain("#1");
    expect(reports.join("\n")).toContain("#2");
    expect(github.open.size).toBe(2);
    expect(remoteBranches()).toEqual(["main", "one", "two"]);
  });
});

test("openRepository lists the remote's branches as they are now", () => {
  commit("feat/one", "main");
  git(clone, "fetch", "origin");
  const repository = openRepository(clone);
  commit("feat/one");

  expect(repository.listBranches()).toEqual(
    new Map([
      ["feat/one", head("feat/one")],
      ["main", head("main")],
    ])
  );
});

describe("connectGitHub", () => {
  /** Serves one merged pull request, `one`, with an unmerged one on top. */
  const serveGitHub = (closeStatus = 200) => {
    const writes: string[] = [];
    const node = (number: number, headBranch: string, base: string) => ({
      number,
      headRefName: headBranch,
      headRefOid: head(headBranch),
      baseRefName: base,
      isCrossRepository: false,
      createdAt: "2026-11-01T00:00:00Z",
      commits: { totalCount: 1 },
      timelineItems: { nodes: [] },
    });
    const pages = [node(1, "one", "main"), node(2, "two", "one")];
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        const { pathname } = new URL(request.url);
        if (pathname === "/graphql") {
          // One pull request per page, so the client has to follow the cursor.
          const { variables } = await request.json();
          const index = Number(variables.cursor ?? 0);
          return Response.json({
            data: {
              repository: {
                pullRequests: {
                  pageInfo: {
                    hasNextPage: index + 1 < pages.length,
                    endCursor: String(index + 1),
                  },
                  nodes: [pages[index]],
                },
              },
            },
          });
        }
        if (request.method === "GET") {
          if (pathname === "/repos/owner/name/branches/one") {
            return Response.json({ protected: false });
          }
          return Response.json([
            { number: 8, merge_commit_sha: "other", merged_at: "2026-12-01" },
            {
              number: 9,
              merge_commit_sha: head("main"),
              merged_at: "2026-12-01",
            },
          ]);
        }
        const body = await request.json();
        writes.push(
          `${request.method} ${pathname} ${Object.keys(body)}=${Object.values(body)}`
        );
        return Response.json(
          {},
          { status: body.state === "closed" ? closeStatus : 200 }
        );
      },
    });
    return { server, writes };
  };

  const runAgainst = (url: URL) =>
    run(
      connectGitHub({
        apiUrl: url.origin,
        repository: "owner/name",
        token: "token",
      })
    );

  beforeEach(() => {
    commit("one", "main");
    commit("two", "one");
    mergeToMain("one");
  });

  test("retargets, closes and comments, in that order", async () => {
    const { server, writes } = serveGitHub();
    try {
      expect((await runAgainst(server.url)).failures).toBe(0);
    } finally {
      await server.stop(true);
    }
    expect(writes).toEqual([
      "PATCH /repos/owner/name/pulls/2 base=main",
      "PATCH /repos/owner/name/pulls/1 state=closed",
      expect.stringMatching(
        /^POST \/repos\/owner\/name\/issues\/1\/comments body=.*#9/
      ),
    ]);
    expect(remoteBranches()).toEqual(["main", "two"]);
  });

  test("reports a failure to close after the branch is gone", async () => {
    const { server, writes } = serveGitHub(500);
    try {
      const { failures, reports } = await runAgainst(server.url);
      expect(failures).toBe(1);
      expect(reports.join("\n")).toContain("failed with 500");
    } finally {
      await server.stop(true);
    }
    expect(writes).toHaveLength(2);
    expect(remoteBranches()).toEqual(["main", "two"]);
  });
});
