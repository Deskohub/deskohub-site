import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { isolatedBuildInputs, prepareBuildHandoff } from "./build-inputs.mjs";
import { createIsolatedArchiveBuilder } from "./isolated-archive.mjs";
import { repositoryId } from "./target.mjs";

// Synthetic only: a temporary git repository and a fake Docker that never
// builds, loads or pushes anything.
const git = "/usr/bin/git";
const archiveBytes = Buffer.from("synthetic docker archive, never a real image");
const archiveDigest = createHash("sha256").update(archiveBytes).digest("hex");
const dockerfile = "apps/deskohub-workspace-api/Dockerfile";

let root;
before(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "isolated-archive-test-")));
});
after(() => rm(root, { recursive: true, force: true }));

const gitEnv = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Synthetic",
  GIT_AUTHOR_EMAIL: "synthetic@example.invalid",
  GIT_COMMITTER_NAME: "Synthetic",
  GIT_COMMITTER_EMAIL: "synthetic@example.invalid",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};
const runGit = (cwd, ...args) => execFileSync(git, args, { cwd, env: gitEnv, encoding: "utf8" }).trim();

const handoff = (sha, pr = 17, generation = "901") =>
  prepareBuildHandoff(isolatedBuildInputs(
    desiredPreviewEnvironment({ repository_id: repositoryId, pr_number: pr, head_sha: sha, head_ref: `feat/ref-${pr}` }),
    generation,
  ));

/**
 * A local fake Docker: it logs each call and, for `image save`, writes the
 * synthetic archive in the way `mode` names.
 */
const fakeDocker = async (dir, mode) => {
  const log = join(dir, "docker.jsonl");
  const docker = join(dir, "docker");
  await writeFile(docker, `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, env: { ...process.env }, cwd: process.cwd() }) + "\\n");
const mode = ${JSON.stringify(mode)};
process.stdout.write("provider output " + "x".repeat(mode === "noisy" ? 100000 : 10));
process.stderr.write("provider error " + "y".repeat(mode === "noisy" ? 100000 : 10));
if (args[0] === "buildx") {
  if (mode === "failBuild") process.exit(1);
  if (mode === "hangBuild") setTimeout(() => {}, 60000);
  else process.exit(0);
} else {
  if (mode === "failSave") process.exit(1);
  const out = args[3];
  const dir = path.dirname(out);
  const bytes = ${JSON.stringify(archiveBytes.toString("utf8"))};
  if (mode === "noArchive") process.exit(0);
  if (mode === "empty") { fs.writeFileSync(out, ""); process.exit(0); }
  if (mode === "symlink") { fs.writeFileSync(path.join(dir, "real.tar"), bytes); fs.symlinkSync(path.join(dir, "real.tar"), out); fs.renameSync(path.join(dir, "real.tar"), path.join(dir, "..", "moved-${mode}.tar")); process.exit(0); }
  fs.writeFileSync(out, bytes);
  if (mode === "oversized") fs.truncateSync(out, 512 * 1024 * 1024 + 1);
  if (mode === "extraFile") fs.writeFileSync(path.join(dir, "extra"), "x");
  if (mode === "hardlink") fs.linkSync(out, path.join(dir, "..", "hardlink-" + process.pid));
  if (mode === "directory") fs.mkdirSync(path.join(dir, "nested"));
  process.exit(0);
}
`, { mode: 0o700 });
  const calls = () => existsSync(log)
    ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    : [];
  return { docker, calls };
};

/** A fresh workspace with a real candidate checkout, an output directory and fake tools. */
let fixtures = 0;
const fixture = async ({ mode = "ok" } = {}) => {
  const base = join(root, `case-${++fixtures}`);
  await mkdir(base, { mode: 0o700 });
  const workspace = join(base, "workspace");
  const candidate = join(workspace, "candidate");
  await mkdir(join(candidate, "apps/deskohub-workspace-api"), { recursive: true });
  await writeFile(join(candidate, dockerfile), "FROM scratch AS production\n");
  runGit(candidate, "init", "--quiet");
  runGit(candidate, "add", "--all");
  runGit(candidate, "commit", "--quiet", "--message", "synthetic");
  const sha = runGit(candidate, "rev-parse", "HEAD");
  const directory = join(base, "out");
  await mkdir(directory, { mode: 0o700 });
  const tools = join(base, "tools");
  await mkdir(tools, { mode: 0o700 });
  const fake = await fakeDocker(tools, mode);
  return { base, workspace, candidate, sha, directory, output: handoff(sha), ...fake };
};

const builderFor = (docker, timeouts) =>
  createIsolatedArchiveBuilder({ tools: { git, docker }, ...(timeouts ? { timeouts } : {}) });

describe("buildIsolatedArchive", () => {
  test("builds with the exact handoff arguments and returns the archive's digest", async () => {
    const f = await fixture();
    process.env.ISOLATED_ARCHIVE_AMBIENT_SECRET = "must-not-reach-tools";
    try {
      const result = await builderFor(f.docker)({ output: f.output, workspace: f.workspace, directory: f.directory });
      assert.deepEqual(result, { artifact_name: f.output, image_tar_digest: archiveDigest });
    } finally {
      delete process.env.ISOLATED_ARCHIVE_AMBIENT_SECRET;
    }
    const calls = f.calls();
    const archive = join(f.directory, "image.tar");
    assert.deepEqual(calls.map(({ args }) => args), [
      isolatedBuildInputs(
        desiredPreviewEnvironment({ repository_id: repositoryId, pr_number: 17, head_sha: f.sha, head_ref: "x" }),
        "901",
      ).buildx_args,
      ["image", "save", "--output", archive, "workspace-backend-preview:artifact"],
    ]);
    assert.deepEqual(calls.map(({ cwd }) => cwd), [f.workspace, f.directory]);
    const home = join(f.directory, "tool-home");
    for (const { env } of calls) {
      assert.deepEqual(env, {
        BUILDX_NO_DEFAULT_ATTESTATIONS: "1",
        DOCKER_CLI_HINTS: "false",
        DOCKER_CONFIG: join(home, "docker"),
        HOME: home,
        LC_ALL: "C",
        PATH: "/usr/sbin:/usr/bin:/sbin:/bin",
        TMPDIR: home,
      });
    }
    assert.deepEqual(await readdir(f.directory), ["image.tar"]);
  });

  for (const change of ["edited", "staged", "untracked", "ignored"]) {
    test("refuses a " + change + " build context even when HEAD matches", async () => {
      const f = await fixture();
      if (change === "ignored") await writeFile(join(f.candidate, ".git/info/exclude"), "extra\n");
      const file = change === "untracked" || change === "ignored" ? "extra" : dockerfile;
      await writeFile(join(f.candidate, file), "changed context\n");
      if (change === "staged") runGit(f.candidate, "add", file);
      assert.equal(await builderFor(f.docker)(f), undefined);
      assert.deepEqual(f.calls(), []);
    });
  }

  test("both Git checks receive only the fixed runner environment", async () => {
    const f = await fixture();
    const wrapper = join(f.base, "tools", "git");
    const log = join(f.base, "git-keys");
    await writeFile(wrapper, `#!${process.execPath}
require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(Object.keys(process.env).sort()) + "\\n");
require("node:child_process").execFileSync("/usr/bin/git", process.argv.slice(2), { stdio: "inherit" });
`, { mode: 0o700 });
    const build = createIsolatedArchiveBuilder({ tools: { git: wrapper, docker: f.docker } });
    assert.equal((await build(f))?.image_tar_digest, archiveDigest);
    const keys = [
      "GIT_CEILING_DIRECTORIES", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_DIR",
      "GIT_NO_REPLACE_OBJECTS", "GIT_TERMINAL_PROMPT", "HOME", "LC_ALL", "PATH", "TMPDIR",
    ];
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)), [keys, keys]);
  });

  test("discards tool output of any size", async () => {
    const f = await fixture({ mode: "noisy" });
    const result = await builderFor(f.docker)({ output: f.output, workspace: f.workspace, directory: f.directory });
    assert.deepEqual(result, { artifact_name: f.output, image_tar_digest: archiveDigest });
  });

  test("runs nothing for a malformed, foreign or stale handoff", async () => {
    const f = await fixture();
    const build = builderFor(f.docker);
    for (const output of [
      undefined,
      "",
      { artifact_name: f.output },
      `${f.output}\n`,
      f.output.replace("-1-901", "-2-901"),
      f.output.replace("-901", "-0901"),
      f.output.toUpperCase(),
      `${f.output} --push`,
    ]) {
      assert.equal(await build({ output, workspace: f.workspace, directory: f.directory }), undefined);
    }
    // A well-formed handoff for another commit fails the HEAD check.
    assert.equal(await build({ output: handoff("c".repeat(40)), workspace: f.workspace, directory: f.directory }), undefined);
    assert.deepEqual(f.calls(), []);
  });

  test("refuses a candidate HEAD that moved off the handoff's commit", async () => {
    const f = await fixture();
    await writeFile(join(f.candidate, "later"), "x");
    runGit(f.candidate, "add", "--all");
    runGit(f.candidate, "commit", "--quiet", "--message", "later");
    assert.equal(await builderFor(f.docker)(f), undefined);
    assert.deepEqual(f.calls(), []);
  });

  const refusesWorkspace = (name, mutate) =>
    test(`refuses ${name} without running Docker`, async () => {
      const f = await fixture();
      const input = { output: f.output, workspace: f.workspace, directory: f.directory };
      await mutate(f, input);
      assert.equal(await builderFor(f.docker)(input), undefined);
      assert.deepEqual(f.calls(), []);
    });

  refusesWorkspace("a relative workspace", (f, input) => {
    input.workspace = "workspace";
  });
  refusesWorkspace("a symlinked workspace", async (f, input) => {
    input.workspace = join(f.base, "link");
    await symlink(f.workspace, input.workspace);
  });
  refusesWorkspace("a missing candidate", (f) => rename(f.candidate, join(f.workspace, "elsewhere")));
  refusesWorkspace("a symlinked candidate", async (f) => {
    const moved = join(f.base, "real-candidate");
    await rename(f.candidate, moved);
    await symlink(moved, f.candidate);
  });
  refusesWorkspace("a candidate whose .git is a gitfile", async (f) => {
    const moved = join(f.base, "gitdir");
    await rename(join(f.candidate, ".git"), moved);
    await writeFile(join(f.candidate, ".git"), `gitdir: ${moved}\n`);
  });
  refusesWorkspace("a candidate whose .git is a symlink", async (f) => {
    const moved = join(f.base, "gitdir");
    await rename(join(f.candidate, ".git"), moved);
    await symlink(moved, join(f.candidate, ".git"));
  });
  refusesWorkspace("a linked worktree .git", (f) => writeFile(join(f.candidate, ".git", "commondir"), "..\n"));
  refusesWorkspace("a symlinked Dockerfile", async (f) => {
    const path = join(f.candidate, dockerfile);
    await rename(path, join(f.base, "Dockerfile"));
    await symlink(join(f.base, "Dockerfile"), path);
  });
  refusesWorkspace("a symlinked directory on the Dockerfile path", async (f) => {
    const apps = join(f.candidate, "apps");
    await rename(apps, join(f.base, "apps"));
    await symlink(join(f.base, "apps"), apps);
  });
  refusesWorkspace("a Dockerfile that is a directory", async (f) => {
    const path = join(f.candidate, dockerfile);
    await rm(path);
    await mkdir(path);
  });
  refusesWorkspace("a relative output directory", (f, input) => {
    input.directory = "out";
  });
  refusesWorkspace("an output directory inside the workspace", async (f, input) => {
    input.directory = join(f.workspace, "out");
    await mkdir(input.directory, { mode: 0o700 });
  });
  refusesWorkspace("an output directory that contains the workspace", (f, input) => {
    input.directory = f.base;
  });
  refusesWorkspace("a non-empty output directory", (f) => writeFile(join(f.directory, "stale"), "x"));
  refusesWorkspace("an output directory others can read", (f) => chmod(f.directory, 0o750));
  refusesWorkspace("a symlinked output directory", async (f, input) => {
    input.directory = join(f.base, "out-link");
    await symlink(f.directory, input.directory);
  });
  refusesWorkspace("a Docker others can write", (f) => chmod(f.docker, 0o722));
  refusesWorkspace("a Docker in a directory others can write", (f) => chmod(join(f.base, "tools"), 0o777));

  test("refuses relative or missing tools", async () => {
    const f = await fixture();
    const input = { output: f.output, workspace: f.workspace, directory: f.directory };
    for (const tools of [{ git, docker: "docker" }, { git: "git", docker: f.docker }, { git, docker: join(f.base, "none") }]) {
      assert.equal(await createIsolatedArchiveBuilder({ tools })(input), undefined);
    }
    assert.deepEqual(f.calls(), []);
  });

  const refusesDocker = (mode, calls, timeouts) =>
    test(`refuses the result when Docker ${mode}`, async () => {
      const f = await fixture({ mode });
      const input = { output: f.output, workspace: f.workspace, directory: f.directory };
      assert.equal(await builderFor(f.docker, timeouts)(input), undefined);
      assert.equal(f.calls().length, calls, "no retry");
    });

  refusesDocker("failBuild", 1);
  refusesDocker("hangBuild", 1, { git: 30_000, build: 500, save: 30_000 });
  refusesDocker("failSave", 2);
  refusesDocker("noArchive", 2);
  refusesDocker("empty", 2);
  refusesDocker("oversized", 2);
  refusesDocker("symlink", 2);
  refusesDocker("hardlink", 2);
  refusesDocker("extraFile", 2);
  refusesDocker("directory", 2);
});
