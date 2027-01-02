import { afterEach, describe, expect, test } from "bun:test";
import {
  type AlertIssue,
  checkPreviewDatabases,
  connectServices,
  type Database,
  type Services,
} from "./check-preview-databases";
import type {
  MainStatus,
  OpenPullRequest,
  Repository,
} from "./close-merged-pull-requests";

const now = Date.parse("2027-01-20T06:00:00Z");
const daysAgo = (days: number) =>
  new Date(now - days * 24 * 60 * 60 * 1000).toISOString();

const merged: MainStatus = {
  kind: "merged",
  mergeSha: "merge",
  mergedAt: daysAgo(3),
};
const unmerged: MainStatus = { kind: "not-in-main" };

type Branch = {
  readonly status: MainStatus;
  readonly activeAt?: string;
  readonly isProtected?: boolean;
};

/** One project's branches, pull requests, databases and alert issue. */
class World {
  readonly branches = new Map<string, Branch>();
  readonly deletedAt = new Map<string, string>();
  readonly moved = new Set<string>();
  pullRequests: OpenPullRequest[] = [];
  databases: Database[] = [
    { name: "production", createdAt: daysAgo(200), isDefault: true },
  ];
  issue: AlertIssue | undefined;
  comments: string[] = [];
  reports: string[] = [];
  onProtectionCheck: (branch: string) => void = () => {};

  addBranch(name: string, status: MainStatus, activeAt?: string) {
    this.branches.set(name, { status, activeAt });
  }
  addDatabase(name: string, createdAt = daysAgo(30)) {
    this.databases.push({ name, createdAt, isDefault: false });
  }
  addPullRequest(
    headBranch: string,
    baseBranch = "main",
    overrides: Partial<OpenPullRequest> = {}
  ) {
    this.pullRequests.push({
      number: this.pullRequests.length + 1,
      headBranch,
      headSha: headBranch,
      baseBranch,
      isFork: false,
      createdAt: daysAgo(10),
      commitCount: 1,
      lastForcePushAt: undefined,
      ...overrides,
    });
  }

  // Each fake branch's commit is its own name.
  readonly repository: Repository = {
    listBranches: () =>
      new Map([...this.branches.keys()].map((name) => [name, name])),
    mainStatus: (sha) => this.branches.get(sha)?.status ?? unmerged,
    deleteBranchAt: (branch) => {
      if (this.moved.has(branch)) return "moved";
      this.branches.delete(branch);
      this.deletedAt.set(branch, new Date(now).toISOString());
      return "deleted";
    },
  };

  services: Services = {
    listDatabases: async () => this.databases,
    lastActivityAt: async (branch) =>
      this.branches.get(branch)?.activeAt ?? this.deletedAt.get(branch),
    findAlert: async () => this.issue,
    openAlert: async (body) => {
      this.issue = { number: 1, body };
    },
    updateAlert: async (number, body) => {
      this.issue = { number, body };
    },
    commentOnAlert: async (_number, body) => {
      this.comments.push(body);
    },
    closeAlert: async () => {
      this.issue = undefined;
    },
  };

  check = (dryRun = false) =>
    checkPreviewDatabases({
      github: {
        listOpenPullRequests: async () => this.pullRequests,
        isBranchProtected: async (branch) => {
          this.onProtectionCheck(branch);
          return this.branches.get(branch)?.isProtected ?? false;
        },
      },
      repository: this.repository,
      services: this.services,
      report: (line) => this.reports.push(line),
      now: () => now,
      dryRun,
    });
}

describe("merged branches without a pull request", () => {
  test("are deleted after a day", async () => {
    const world = new World();
    world.addBranch("merged", merged, daysAgo(2));
    world.addBranch("just-merged", merged, daysAgo(0.5));
    world.addBranch("unmerged", unmerged, daysAgo(2));

    expect(await world.check()).toBe(0);
    expect([...world.branches.keys()]).toEqual(["just-merged", "unmerged"]);
  });

  test("stay while something still needs them", async () => {
    const world = new World();
    const names = [
      "main",
      "e2e/nightly",
      "release-please--branches--main",
      "open",
      "base-of-open",
      "base-of-fork",
      "guarded",
      "moved",
      "unknown-activity",
    ];
    for (const name of names) world.addBranch(name, merged, daysAgo(30));
    world.addPullRequest("open");
    world.addPullRequest("stacked", "base-of-open");
    world.addPullRequest("from-fork", "base-of-fork", { isFork: true });
    world.branches.set("guarded", {
      status: merged,
      activeAt: daysAgo(30),
      isProtected: true,
    });
    world.moved.add("moved");
    world.branches.set("unknown-activity", { status: merged });

    expect(await world.check()).toBe(0);
    expect([...world.branches.keys()]).toEqual(names);
  });

  test("stay when a pull request opens during the check", async () => {
    const world = new World();
    world.addBranch("merged", merged, daysAgo(2));
    world.onProtectionCheck = (branch) => world.addPullRequest(branch);

    await world.check();
    expect([...world.branches.keys()]).toEqual(["merged"]);
  });

  test("don't stop the others or the alert when one fails", async () => {
    const world = new World();
    world.addBranch("broken", merged, daysAgo(2));
    world.addBranch("merged", merged, daysAgo(2));
    world.addDatabase("preview/gone");
    world.onProtectionCheck = (branch) => {
      if (branch === "broken") throw new Error("GitHub is down");
    };

    expect(await world.check()).toBe(1);
    expect([...world.branches.keys()]).toEqual(["broken"]);
    expect(world.issue?.body).toContain("preview/gone");
  });
});

describe("the alert", () => {
  test("lists abandoned work and never deletes it", async () => {
    const world = new World();
    world.addBranch("abandoned", unmerged, daysAgo(8));
    world.addBranch("recent", unmerged, daysAgo(6));
    world.addBranch("in-review", unmerged, daysAgo(60));
    world.addBranch("without-database", unmerged, daysAgo(60));
    world.addPullRequest("in-review");
    for (const name of ["abandoned", "recent", "in-review"])
      world.addDatabase(`preview/${name}`);

    await world.check();
    expect(world.branches.size).toBe(4);
    expect(world.issue?.body).toContain("`abandoned`");
    for (const name of ["recent", "in-review", "without-database"])
      expect(world.issue?.body).not.toContain(name);
  });

  test("lists databases the integration left behind", async () => {
    const world = new World();
    world.addDatabase("preview/old");
    world.deletedAt.set("old", daysAgo(3));
    world.addDatabase("preview/just-deleted");
    world.deletedAt.set("just-deleted", daysAgo(1));
    world.addDatabase("preview/never-seen", daysAgo(3));

    await world.check();
    expect(world.issue?.body).toContain(
      "`preview/old`, branch deleted 2027-01-17"
    );
    expect(world.issue?.body).toContain(
      "`preview/never-seen`, database created 2027-01-17, branch activity unknown"
    );
    expect(world.issue?.body).not.toContain("just-deleted");
  });

  test("leaves databases made by hand alone but counts them", async () => {
    const world = new World();
    world.addDatabase("staging", daysAgo(90));
    await world.check();
    expect(world.issue).toBeUndefined();

    for (let index = 1; index <= 19; index += 1)
      world.addDatabase(`staging-${index}`, daysAgo(90));
    await world.check();
    expect(world.issue?.body).toContain("21 now");
    expect(world.issue?.body).not.toContain("staging");
  });

  test("survives GitHub failing to tell a branch's activity", async () => {
    const world = new World();
    world.addBranch("abandoned", unmerged, daysAgo(8));
    world.addDatabase("preview/abandoned");
    await world.check();

    for (let index = 1; index <= 19; index += 1)
      world.addDatabase(`preview/gone-${index}`);
    const { lastActivityAt } = world.services;
    world.services = {
      ...world.services,
      lastActivityAt: async () => {
        throw new Error("GitHub is down");
      },
    };
    expect(await world.check()).toBe(20);
    expect(world.issue?.body).toContain("21 now");
    expect(world.issue?.body).toContain("`abandoned`, not checked this time");
    expect(world.issue?.body).not.toContain("gone-1");

    // What was listed before isn't announced again once it can be checked.
    world.services = { ...world.services, lastActivityAt };
    world.databases = world.databases.slice(0, 2);
    await world.check();
    expect(world.comments).toHaveLength(1);
    expect(world.comments[0]).not.toContain("abandoned");
  });

  test("opens above 20 databases, production included, and closes at 20", async () => {
    const world = new World();
    for (let index = 1; index <= 20; index += 1) {
      world.addBranch(`work-${index}`, unmerged, daysAgo(1));
      world.addDatabase(`preview/work-${index}`);
    }
    await world.check();
    expect(world.issue?.body).toContain("21 now");

    world.databases.pop();
    await world.check();
    expect(world.issue).toBeUndefined();
  });

  test("comments only about what is new", async () => {
    const world = new World();
    // A name that would end the hidden comment early if written as it is.
    world.addBranch("odd-->name", unmerged, daysAgo(8));
    world.addDatabase("preview/odd-->name");
    await world.check();
    await world.check();
    expect(world.comments).toEqual([]);

    world.addBranch("second", unmerged, daysAgo(8));
    world.addDatabase("preview/second");
    await world.check();
    expect(world.comments).toHaveLength(1);
    expect(world.comments[0]).toContain("`second`");
    expect(world.comments[0]).not.toContain("odd");
    expect(world.issue?.body).toContain("`second`");
  });

  test("a dry run reports everything and changes nothing", async () => {
    const world = new World();
    world.addBranch("merged", merged, daysAgo(2));
    world.addBranch("abandoned", unmerged, daysAgo(8));
    world.addDatabase("preview/abandoned");

    await world.check(true);
    expect(world.branches.size).toBe(2);
    expect(world.issue).toBeUndefined();
    expect(world.reports.join("\n")).toContain("would delete merged");
    expect(world.reports.join("\n")).toContain("`abandoned`");
  });
});

describe("connectServices", () => {
  let server: ReturnType<typeof Bun.serve> | undefined;
  afterEach(() => server?.stop(true));

  const serve = (answer: (request: Request, url: URL) => unknown) => {
    const requests: string[] = [];
    server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        const url = new URL(request.url);
        const body = request.method === "GET" ? "" : await request.text();
        requests.push(`${request.method} ${url.pathname} ${body}`.trim());
        return Response.json(answer(request, url));
      },
    });
    const apiUrl = server.url.origin;
    const services = connectServices({
      github: { apiUrl, repository: "owner/name", token: "github" },
      neon: { apiUrl, projectId: "project", apiKey: "neon" },
      assignee: "someone",
    });
    return { services, requests };
  };

  test("reads every page of databases", async () => {
    const branch = (name: string) => ({
      name,
      created_at: "2027-01-01T00:00:00Z",
      default: name === "production",
    });
    const { services } = serve((request, url) => {
      expect(request.headers.get("authorization")).toBe("Bearer neon");
      const cursor = url.searchParams.get("cursor");
      // Neon keeps returning a cursor after the last page.
      if (cursor === null)
        return { branches: [branch("production")], pagination: { next: "a" } };
      if (cursor === "a")
        return { branches: [branch("preview/b")], pagination: { next: "b" } };
      return { branches: [], pagination: { next: "b" } };
    });

    const databases = await services.listDatabases();
    expect(databases.map(({ name, isDefault }) => [name, isDefault])).toEqual([
      ["production", true],
      ["preview/b", false],
    ]);
  });

  test("asks for one branch's latest activity", async () => {
    const { services } = serve((_request, url) =>
      url.searchParams.get("ref") === "refs/heads/feat/one"
        ? [{ timestamp: "2027-01-01T00:00:00Z" }]
        : []
    );
    expect(await services.lastActivityAt("feat/one")).toBe(
      "2027-01-01T00:00:00Z"
    );
    expect(await services.lastActivityAt("other")).toBeUndefined();
  });

  test("finds only the issue it wrote, on any page", async () => {
    const own = {
      number: 7,
      body: "Text\n\n<!-- known: too-many -->",
      user: { login: "github-actions[bot]" },
    };
    const others = [
      { ...own, number: 1, body: null },
      { ...own, number: 2, body: "Another workflow's issue" },
      { ...own, number: 3, user: { login: "someone" } },
      { ...own, number: 4, pull_request: {} },
    ];
    const firstPage = Array.from({ length: 25 }, () => others).flat();
    let secondPage: unknown[] = [own];
    const { services } = serve((_request, url) => {
      if (url.searchParams.get("labels") !== "preview-databases") return [];
      return url.searchParams.get("page") === "1" ? firstPage : secondPage;
    });

    expect(await services.findAlert()).toEqual({ number: 7, body: own.body });
    secondPage = [];
    expect(await services.findAlert()).toBeUndefined();
  });

  test("labels and assigns a new issue", async () => {
    const { services, requests } = serve(() => ({}));
    await services.openAlert("text");
    expect(requests[0]).toContain('"labels":["preview-databases"]');
    expect(requests[0]).toContain('"assignees":["someone"]');
  });
});
