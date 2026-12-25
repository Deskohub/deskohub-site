import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { testEmailAddress } from "@deskohub/test-email";
import { serverReleaseWorkflowPath } from "./live-server-release";

const script = resolve(import.meta.dir, "mobile-ota-release.ts");
const repository = "synthetic/site";

interface FakeJob {
  readonly name: string;
  readonly conclusion: string | null;
  /** Minutes after the test's start of time. */
  readonly completed: number;
}
interface FakeRun {
  readonly commit: string;
  readonly updated: number;
  readonly jobs: readonly FakeJob[];
  readonly repository?: string;
}

const time = (minutes: number) =>
  new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString();

const cutover = (conclusion: string | null, completed: number): FakeJob => ({
  name: "cutover",
  conclusion,
  completed,
});
/** A release whose cutover ended with `conclusion` at `completed`. */
const release = (
  commit: string,
  completed: number,
  conclusion = "success"
): FakeRun => ({
  commit,
  updated: completed + 1,
  jobs: [cutover(conclusion, completed)],
});

let repo: string;
let runs: readonly FakeRun[] = [];
let github: ReturnType<typeof Bun.serve>;

const git = (...args: readonly string[]) => {
  const { exitCode, stdout, stderr } = Bun.spawnSync(["git", ...args], {
    cwd: repo,
  });
  if (exitCode !== 0) throw new Error(stderr.toString());
  return stdout.toString().trim();
};

let committed = 0;
/** Commits one change per file, one minute after the previous commit. */
const commit = (...files: readonly string[]) => {
  committed += 1;
  for (const file of files) {
    const path = join(repo, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `change ${committed}\n`);
  }
  git("add", "--all");
  const { exitCode, stderr } = Bun.spawnSync(
    ["git", "commit", "--quiet", "--message", `change ${committed}`],
    {
      cwd: repo,
      env: {
        ...process.env,
        GIT_COMMITTER_DATE: time(committed),
        GIT_AUTHOR_DATE: time(committed),
      },
    }
  );
  if (exitCode !== 0) throw new Error(stderr.toString());
  return git("rev-parse", "HEAD");
};

const commitApp = () => commit("apps/deskohub-mobile/src/screen.tsx");
const commitServer = () => commit("apps/deskohub-workspace/app/page.tsx");
/** One commit whose app needs its own server, such as a new request field. */
const commitBoth = () =>
  commit(
    "apps/deskohub-mobile/src/screen.tsx",
    "packages/workspace-customer-api/src/api.ts"
  );

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "mobile-ota-release-"));
  runs = [];
  committed = 0;
  github = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      const { pathname, searchParams } = new URL(request.url);
      const jobsOf = /\/actions\/runs\/(\d+)\/jobs$/.exec(pathname)?.[1];
      if (jobsOf !== undefined && searchParams.get("filter") === "all") {
        return Response.json({
          jobs: runs[Number(jobsOf)]?.jobs.map(({ completed, ...job }) => ({
            ...job,
            completed_at: job.conclusion === null ? null : time(completed),
          })),
        });
      }
      if (
        pathname ===
        `/repos/${repository}/actions/workflows/deploy-workspace-production.yml/runs`
      ) {
        return Response.json({
          workflow_runs: runs.map((run, id) => ({
            id,
            head_sha: run.commit,
            updated_at: time(run.updated),
            head_repository: { full_name: run.repository ?? repository },
          })),
        });
      }
      return new Response("Unexpected request", { status: 404 });
    },
  });

  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.email", testEmailAddress("mobile-ota-release"));
  git("config", "user.name", "Test");
  // The real path filter decides what counts as a server change.
  mkdirSync(dirname(join(repo, serverReleaseWorkflowPath)), {
    recursive: true,
  });
  copyFileSync(
    resolve(import.meta.dir, "../../../..", serverReleaseWorkflowPath),
    join(repo, serverReleaseWorkflowPath)
  );
});

afterEach(async () => {
  await github.stop(true);
  rmSync(repo, { recursive: true, force: true });
});

const run = (args: readonly string[]) =>
  spawn([process.execPath, script, ...args]);

const spawn = async (
  command: readonly string[],
  env: Readonly<Record<string, string>> = {}
) => {
  const child = Bun.spawn([...command], {
    cwd: repo,
    env: {
      ...process.env,
      ...env,
      GITHUB_API_URL: github.url.origin,
      GITHUB_REPOSITORY: repository,
      GITHUB_TOKEN: "synthetic-token",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const outputs = new Map(
    stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const split = line.indexOf("=");
        return [line.slice(0, split), line.slice(split + 1)] as const;
      })
  );
  return { exitCode, stderr, stdout, outputs };
};

/** The commit a run would publish, `null` when it publishes nothing. */
const select = async (...args: readonly string[]) => {
  const { exitCode, stderr, outputs } = await run([
    "select",
    "--main",
    "main",
    ...args,
  ]);
  if (exitCode !== 0) return { failed: stderr };
  return outputs.get("should-publish") === "true"
    ? outputs.get("commit")
    : null;
};
const onEvent = (event: string) => select("--event-commit", event);

const supportingScript =
  "apps/deskohub-mobile/scripts/release/mobile-ota-release.ts";
/** The first commit that can publish, live since minute 10. */
const startLive = () => {
  const commitSha = commit(supportingScript);
  runs = [release(commitSha, 10)];
  return commitSha;
};

describe("which commit's app may be published", () => {
  test("an app that needs its server waits until that release is confirmed", async () => {
    startLive();
    const change = commitBoth();
    expect(await onEvent(change)).toBeNull();

    runs = [{ ...release(change, 20), jobs: [cutover(null, 20)] }, ...runs];
    expect(await onEvent(change)).toBeNull();

    runs = [release(change, 20), ...runs.slice(1)];
    expect(await onEvent(change)).toBe(change);
  });

  test.each(["failure", "cancelled", "skipped"])(
    "a release whose cutover ended in %s lets nothing out",
    async (conclusion) => {
      startLive();
      const change = commitBoth();
      runs = [release(change, 20, conclusion), ...runs];
      expect(await onEvent(change)).toBeNull();
      // An app change on top of it still carries that commit.
      expect(await onEvent(commitApp())).toBeNull();
    }
  );

  test("an app-only change goes out at once, but not past a waiting server change", async () => {
    startLive();
    const app = commitApp();
    expect(await onEvent(app)).toBe(app);

    const server = commitServer();
    const later = commitApp();
    expect(await onEvent(later)).toBeNull();

    // The server's release then takes the later app change with it.
    runs = [release(server, 30), ...runs];
    expect(await onEvent(server)).toBe(later);
  });

  test("an app waits for a changed patch, which the server installs with", async () => {
    startLive();
    const patch = "patches/oauth-provider.patch";
    const both = commit(patch, "apps/deskohub-mobile/src/screen.tsx");
    expect(await onEvent(both)).toBeNull();
    const later = commitApp();
    expect(await onEvent(later)).toBeNull();

    runs = [release(both, 20), ...runs];
    expect(await onEvent(both)).toBe(later);
  });

  test("a replaced release's app goes out with the newer one, and an older run that ends late changes nothing", async () => {
    const first = startLive();
    const replaced = commitBoth();
    const newest = commitBoth();
    runs = [release(newest, 30), release(replaced, 12, "cancelled"), ...runs];
    expect(await onEvent(newest)).toBe(newest);
    expect(await onEvent(replaced)).toBe(newest);
    expect(await onEvent(first)).toBe(newest);
  });

  test("after a revert the reverting commit's app goes out, never the reverted one", async () => {
    startLive();
    const reverted = commitBoth();
    git("revert", "--no-edit", "HEAD");
    const revert = git("rev-parse", "HEAD");
    runs = [release(revert, 30), release(reverted, 20, "failure"), ...runs];
    for (const event of [reverted, revert]) {
      expect(await onEvent(event)).toBe(revert);
    }
  });

  test("a release someone runs again is the live one", async () => {
    const first = startLive();
    const second = commitBoth();
    runs = [
      release(second, 20),
      {
        commit: first,
        updated: 41,
        jobs: [cutover("success", 10), cutover("success", 40)],
      },
    ];
    expect(await onEvent(first)).toBe(first);
    expect(await onEvent(second)).toBeNull();
  });

  test("a failed second attempt leaves the first attempt's confirmation standing", async () => {
    startLive();
    const change = commitBoth();
    runs = [
      {
        commit: change,
        updated: 41,
        jobs: [cutover("success", 20), cutover("failure", 40)],
      },
      ...runs,
    ];
    expect(await onEvent(change)).toBe(change);
  });

  test("a later job's failure doesn't hold back the app of a live server", async () => {
    startLive();
    const change = commitBoth();
    runs = [
      {
        commit: change,
        updated: 26,
        jobs: [
          cutover("success", 20),
          { name: "move-campaign-texts", conclusion: "failure", completed: 25 },
        ],
      },
      ...runs,
    ];
    expect(await onEvent(change)).toBe(change);
  });

  test("a fork's run proves nothing", async () => {
    startLive();
    const change = commitBoth();
    runs = [{ ...release(change, 20), repository: "fork/site" }, ...runs];
    expect(await onEvent(change)).toBeNull();
  });

  test("nothing goes out without a confirmed release, or when GitHub can't answer", async () => {
    const change = startLive();
    runs = [];
    expect(await onEvent(change)).toBeNull();
    await github.stop(true);
    expect(await onEvent(change)).toHaveProperty("failed");
  });

  test("a live commit from before this check publishes nothing", async () => {
    const old = commitBoth();
    commit(supportingScript, "apps/deskohub-workspace/scripts/publish.ts");
    runs = [release(old, 10)];
    expect(await onEvent(old)).toBeNull();
  });
});

describe("publishing by hand", () => {
  test("without a commit it takes the newest one the server covers", async () => {
    const live = startLive();
    commitBoth();
    expect(await select()).toBe(live);
  });

  test("a named commit passes the same check, unless that is skipped", async () => {
    const live = startLive();
    const waiting = commitBoth();
    expect(await select("--commit", live)).toBe(live);
    expect(await select("--commit", waiting)).toHaveProperty("failed");
    expect(await select("--commit", waiting, "--skip-server-check")).toBe(
      waiting
    );
  });

  test("skipping the check needs a full commit that is on main", async () => {
    startLive();
    git("checkout", "--quiet", "-b", "side");
    const side = commitApp();
    expect(await select("--skip-server-check")).toHaveProperty("failed");
    for (const name of [side, "main"]) {
      expect(
        await select("--commit", name, "--skip-server-check")
      ).toHaveProperty("failed");
    }
  });
});

describe("which tagged commit a store build may be made from", () => {
  const { jobs } = Bun.YAML.parse(
    readFileSync(
      resolve(
        import.meta.dir,
        "../../../../.github/workflows/mobile-release.yml"
      ),
      "utf8"
    )
  ) as {
    jobs: Record<string, { steps: { name?: string; run?: string }[] }>;
  };
  const check = jobs.build?.steps.find(
    ({ name }) => name === "Require the tagged commit's server to be live"
  )?.run;

  /** Runs the workflow's own step for a tag on `tagged`. */
  const runCheck = async (tagged: string) => {
    if (check === undefined) throw new Error("The build has no server check");
    git("update-ref", "refs/remotes/origin/main", "main");
    return await spawn(
      ["bash", "-c", check.replaceAll(supportingScript, script)],
      { GITHUB_SHA: tagged, GITHUB_STEP_SUMMARY: join(repo, ".git/summary") }
    );
  };
  const storeBuild = async (tagged: string) =>
    (await runCheck(tagged)).exitCode === 0 ? "builds" : "refused";

  test("a tag is refused until its server is confirmed, and a re-run then builds it", async () => {
    startLive();
    const tagged = commitBoth();
    expect(await storeBuild(tagged)).toBe("refused");
    runs = [{ ...release(tagged, 20), jobs: [cutover(null, 20)] }, ...runs];
    expect(await storeBuild(tagged)).toBe("refused");
    runs = [release(tagged, 20), ...runs.slice(1)];
    expect(await storeBuild(tagged)).toBe("builds");
  });

  test("a version bump alone needs no server release, but not past a waiting one", async () => {
    startLive();
    const bump = () =>
      commit(
        "apps/deskohub-mobile/app.json",
        "apps/deskohub-mobile/CHANGELOG.md"
      );
    expect(await storeBuild(bump())).toBe("builds");
    commitServer();
    expect(await storeBuild(bump())).toBe("refused");
  });

  test.each(["failure", "cancelled", "skipped"])(
    "a server release that ended in %s builds nothing until a newer one is live",
    async (conclusion) => {
      startLive();
      const tagged = commitBoth();
      runs = [release(tagged, 20, conclusion), ...runs];
      expect(await storeBuild(tagged)).toBe("refused");
      const newer = commitServer();
      runs = [release(newer, 30), ...runs];
      expect(await storeBuild(tagged)).toBe("builds");
    }
  );

  test("a re-run is refused once an older server release is live again", async () => {
    const first = startLive();
    const tagged = commitBoth();
    runs = [release(tagged, 20), ...runs];
    expect(await storeBuild(tagged)).toBe("builds");
    runs = [
      release(tagged, 20),
      { commit: first, updated: 41, jobs: [cutover("success", 40)] },
    ];
    expect(await storeBuild(tagged)).toBe("refused");
  });

  test("the step suggests a re-run only when a later server release can help", async () => {
    // The step's own annotation, next to the reason the script gives.
    const suggestsRerun = async (tagged: string) => {
      const { exitCode, stdout, stderr } = await runCheck(tagged);
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain("::error");
      return stdout.includes("::error");
    };
    startLive();
    const waiting = commitBoth();
    expect(await suggestsRerun(waiting)).toBe(true);
    runs = [];
    expect(await suggestsRerun(waiting)).toBe(true);

    git("checkout", "--quiet", "-b", "side");
    const side = commitApp();
    git("checkout", "--quiet", "main");
    expect(await suggestsRerun(side)).toBe(false);
    await github.stop(true);
    expect(await suggestsRerun(waiting)).toBe(false);
  });

  test("a commit that isn't on main is refused, and so is everything when GitHub can't answer", async () => {
    const live = startLive();
    git("checkout", "--quiet", "-b", "side");
    expect(await storeBuild(commitApp())).toBe("refused");
    await github.stop(true);
    expect(await storeBuild(live)).toBe("refused");
  });
});

describe("which platforms need the commit", () => {
  const update = (commitSha: string | null) => ({
    type: "update",
    commit: commitSha,
  });
  const platforms = async (
    commitSha: string,
    published: object,
    ...args: readonly string[]
  ) => {
    const file = join(repo, ".git", "published.json");
    writeFileSync(
      file,
      JSON.stringify([
        { platform: "android", runtimeVersion: "rv-a", published },
        {
          platform: "ios",
          runtimeVersion: "rv-i",
          published: update(commitSha),
        },
      ])
    );
    const { exitCode, outputs, stderr } = await run([
      "platforms",
      "--main",
      "main",
      "--commit",
      commitSha,
      "--published",
      file,
      ...args,
    ]);
    if (exitCode !== 0) return { failed: stderr };
    return outputs.get("platforms");
  };

  test("a changed app replaces an older one, and a platform that has it is left alone", async () => {
    const first = commitApp();
    const second = commitApp();
    expect(await platforms(second, update(first))).toBe("android");
    expect(await platforms(second, { type: "none" })).toBe("android");
    // Updates from before commits were recorded.
    expect(await platforms(second, update(null))).toBe("android");
  });

  test("a release that changes nothing in the app doesn't publish it again", async () => {
    const app = commitApp();
    expect(await platforms(commitServer(), update(app))).toBe("");
  });

  test("moving a native file to a web-only name changes the native app", async () => {
    const native = commit("apps/deskohub-mobile/src/widget.native.tsx");
    git(
      "mv",
      "apps/deskohub-mobile/src/widget.native.tsx",
      "apps/deskohub-mobile/src/widget.web.tsx"
    );
    expect(await platforms(commit(), update(native))).toBe("android");
  });

  test("an older app never replaces the published one, except by request", async () => {
    const older = commitApp();
    const newer = commitApp();
    expect(await platforms(older, update(newer))).toBe("");
    expect(await platforms(older, update(newer), "--republish")).toBe(
      "android ios"
    );
  });

  test("a published commit that isn't on main fails the run and names the way out", async () => {
    commitApp();
    git("checkout", "--quiet", "-b", "hotfix");
    const hotfix = commitApp();
    git("checkout", "--quiet", "main");
    const covered = commitApp();

    for (const published of [hotfix, "0".repeat(40)]) {
      const result = await platforms(covered, update(published));
      expect(result).toEqual({ failed: expect.stringContaining(published) });
      expect(result).toEqual({
        failed: expect.stringContaining(`commit=${covered}`),
      });
      expect(await platforms(covered, update(published), "--republish")).toBe(
        "android ios"
      );
    }
  });

  test("an app rolled back by hand stays back until the app changes again", async () => {
    commitApp();
    const rollback = {
      type: "rollBackToEmbedded",
      publishedAt: time(committed + 0.5),
    };
    expect(await platforms(commitServer(), rollback)).toBe("");
    expect(await platforms(commitApp(), rollback)).toBe("android");
  });
});
