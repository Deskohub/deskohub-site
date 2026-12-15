// Builds the candidate image archive on the isolated build runner.
//
// Run only on a throwaway Linux runner that holds no controller state and no
// provider credential. `buildIsolatedArchive` takes the build handoff the
// controller wrote, the absolute workspace the candidate was checked out
// into, and a private empty directory outside that workspace. It:
//
// 1. reads the handoff with `readBuildHandoff`, before running anything;
// 2. requires `<workspace>/candidate` to be a real directory with its own
//    real `.git` directory, whose HEAD git resolves to exactly the handoff's
//    `checkout_sha`;
// 3. requires the handoff's Dockerfile to be a regular file reached through
//    no symlink;
// 4. runs the fixed Docker once with the handoff's exact `buildx_args`, then
//    `docker image save` into `<directory>/image.tar`; and
// 5. requires the directory to hold exactly that one regular, single-link,
//    bounded file and returns its bare SHA-256 with the artifact name.
//
// Git and Docker run at fixed absolute paths without a shell or retries,
// bounded in time, with their output discarded and an environment holding
// nothing but fixed settings and private directories under `directory`: no
// ambient credential, Docker config, proxy or PATH from this process. Any
// doubt returns `undefined`. There is no retry. The caller removes
// `directory` on every exit.
import { spawn } from "node:child_process";
import { lstat, mkdir, readdir, realpath, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { readBuildHandoff } from "./build-inputs.mjs";
import { bareDigestPattern, imageArchiveDigest, maxArchiveBytes, privatelyOwned } from "./image-archive.mjs";
import { shaPattern } from "./target.mjs";

const productionTools = Object.freeze({ git: "/usr/bin/git", docker: "/usr/bin/docker" });
const defaultTimeouts = Object.freeze({ git: 30_000, build: 45 * 60_000, save: 10 * 60_000 });

const candidateName = "candidate";
const archiveName = "image.tar";
const toolHomeName = "tool-home";
const imageTag = "workspace-backend-preview:artifact";
const maxGitOutputBytes = 128;

/** A canonical absolute path that is itself a real directory, not a link. */
const realDirectory = async (path) => {
  if (typeof path !== "string" || !isAbsolute(path) || (await realpath(path)) !== path) return false;
  return (await lstat(path)).isDirectory();
};

/** True when `inner` is `outer` or lies beneath it. */
const within = (outer, inner) => {
  const path = relative(outer, inner);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
};

/** The caller's empty directory, private to this user and apart from the workspace. */
const privateEmptyDirectory = async (directory, workspace, uid) => {
  if (!(await realDirectory(directory)) || within(workspace, directory) || within(directory, workspace)) {
    return false;
  }
  const stats = await lstat(directory);
  return stats.uid === uid && (stats.mode & 0o077) === 0 && (await readdir(directory)).length === 0;
};

/**
 * A tool at a canonical absolute path: a regular executable file that only
 * its owner (this user or root) can write, in a directory likewise private.
 */
const trustedTool = async (tool, uid) => {
  if (typeof tool !== "string" || !isAbsolute(tool) || (await realpath(tool)) !== tool) return false;
  const file = await lstat(tool);
  if (!file.isFile() || !privatelyOwned(file, uid) || (file.mode & 0o111) === 0) return false;
  const parent = await lstat(dirname(tool));
  return parent.isDirectory() && privatelyOwned(parent, uid);
};

/** The handoff's build arguments, when they have the shape this runner builds. */
const buildPlan = (inputs) => {
  const args = inputs.buildx_args;
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string")) return undefined;
  const file = args.indexOf("--file");
  const tag = args.indexOf("--tag");
  if (
    args[0] !== "buildx" ||
    args[1] !== "build" ||
    args.at(-1) !== candidateName ||
    !args.includes("--load") ||
    args.some((arg) => arg === "--push" || arg.startsWith("--output") || arg === "-o") ||
    file === -1 ||
    args.lastIndexOf("--file") !== file ||
    tag === -1 ||
    args.lastIndexOf("--tag") !== tag ||
    args[tag + 1] !== imageTag
  ) {
    return undefined;
  }
  const parts = args[file + 1]?.split("/") ?? [];
  if (parts[0] !== candidateName || parts.length < 2 || parts.some((part) => part === "" || part === "." || part === "..")) {
    return undefined;
  }
  return { args: [...args], dockerfile: parts };
};

/** Every component from the workspace to the Dockerfile is real; the last is a regular file. */
const normalDockerfile = async (workspace, parts) => {
  let path = workspace;
  for (const [index, part] of parts.entries()) {
    path = join(path, part);
    const stats = await lstat(path);
    if (stats.isSymbolicLink()) return false;
    if (index < parts.length - 1 ? !stats.isDirectory() : !stats.isFile()) return false;
  }
  return (await realpath(path)) === path;
};

/** The candidate checkout with its own real `.git` directory, not a linked worktree. */
const ownCheckout = async (workspace) => {
  const candidate = join(workspace, candidateName);
  if (!(await realDirectory(candidate))) return undefined;
  const gitDirectory = join(candidate, ".git");
  if (!(await realDirectory(gitDirectory))) return undefined;
  const linked = await lstat(join(gitDirectory, "commondir")).then(() => true, (error) => error?.code !== "ENOENT");
  return linked ? undefined : { candidate, gitDirectory };
};

/**
 * Runs a tool once without a shell. Resolves to its stdout (at most
 * `maxOutput` bytes; 0 discards it) on a clean exit 0 in time, else undefined.
 * Stderr is always discarded: it can hold provider or build output.
 */
const run = (tool, args, { cwd, env, timeoutMs, maxOutput = 0 }) =>
  new Promise((resolve) => {
    let child;
    try {
      child = spawn(tool, args, {
        cwd,
        env,
        shell: false,
        stdio: ["ignore", maxOutput > 0 ? "pipe" : "ignore", "ignore"],
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        windowsHide: true,
      });
    } catch {
      resolve(undefined);
      return;
    }
    const chunks = [];
    let size = 0;
    let overflow = false;
    child.stdout?.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxOutput) {
        overflow = true;
        child.kill("SIGKILL");
        return;
      }
      chunks.push(chunk);
    });
    child.on("error", () => resolve(undefined));
    child.on("close", (code, signal) => {
      resolve(code === 0 && signal === null && !overflow ? Buffer.concat(chunks).toString("utf8") : undefined);
    });
  });

/** Exactly one regular, single-link, bounded `image.tar` owned by this user. */
const soleArchive = async (directory, uid) => {
  const entries = await readdir(directory);
  if (entries.length !== 1 || entries[0] !== archiveName) return undefined;
  const archive = join(directory, archiveName);
  const stats = await lstat(archive);
  if (
    !stats.isFile() ||
    stats.nlink !== 1 ||
    stats.uid !== uid ||
    stats.size === 0 ||
    stats.size > maxArchiveBytes ||
    (await realpath(archive)) !== archive
  ) {
    return undefined;
  }
  return archive;
};

/**
 * Builds an archive builder. Production uses `buildIsolatedArchive` with the
 * fixed system Git and Docker; tests substitute local fake tools and shorter
 * time limits, never the checks.
 */
export const createIsolatedArchiveBuilder = ({ tools = productionTools, timeouts = defaultTimeouts } = {}) =>
  async ({ output, workspace, directory } = {}) => {
    try {
      const uid = process.getuid?.();
      if (process.platform !== "linux" || uid === undefined) return undefined;
      const inputs = readBuildHandoff(output);
      if (inputs === undefined || typeof inputs.checkout_sha !== "string" || !shaPattern.test(inputs.checkout_sha)) {
        return undefined;
      }
      if (typeof inputs.artifact_name !== "string" || inputs.artifact_name === "") return undefined;
      const plan = buildPlan(inputs);
      if (
        plan === undefined ||
        !(await realDirectory(workspace)) ||
        !(await privateEmptyDirectory(directory, workspace, uid)) ||
        !(await trustedTool(tools.git, uid)) ||
        !(await trustedTool(tools.docker, uid))
      ) {
        return undefined;
      }
      const checkout = await ownCheckout(workspace);
      if (checkout === undefined || !(await normalDockerfile(workspace, plan.dockerfile))) return undefined;

      // Private home and Docker config: no ambient credential, context or
      // builder configuration reaches the tools.
      const home = join(directory, toolHomeName);
      const dockerConfig = join(home, "docker");
      await mkdir(home, { mode: 0o700 });
      await mkdir(dockerConfig, { mode: 0o700 });
      const base = { HOME: home, LC_ALL: "C", PATH: "/usr/sbin:/usr/bin:/sbin:/bin", TMPDIR: home };

      const gitOptions = {
        cwd: checkout.candidate,
        env: {
          ...base,
          GIT_DIR: checkout.gitDirectory,
          GIT_CEILING_DIRECTORIES: workspace,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_NO_REPLACE_OBJECTS: "1",
          GIT_TERMINAL_PROMPT: "0",
        },
        timeoutMs: timeouts.git,
        maxOutput: maxGitOutputBytes,
      };
      const head = await run(tools.git, ["rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"], gitOptions);
      if (head !== `${inputs.checkout_sha}\n`) return undefined;
      // Docker sees the working tree, including files Git would normally ignore.
      const status = await run(tools.git, ["status", "--porcelain=v1", "--ignored", "--untracked-files=all"], gitOptions);
      if (status !== "") return undefined;

      const docker = {
        env: { ...base, DOCKER_CONFIG: dockerConfig, DOCKER_CLI_HINTS: "false", BUILDX_NO_DEFAULT_ATTESTATIONS: "1" },
      };
      const built = await run(tools.docker, plan.args, { ...docker, cwd: workspace, timeoutMs: timeouts.build });
      if (built === undefined) return undefined;
      const archive = join(directory, archiveName);
      const saved = await run(tools.docker, ["image", "save", "--output", archive, imageTag], {
        ...docker,
        cwd: directory,
        timeoutMs: timeouts.save,
      });
      if (saved === undefined) return undefined;

      await rm(home, { recursive: true, force: true });
      if ((await soleArchive(directory, uid)) !== archive) return undefined;
      const digest = await imageArchiveDigest(archive);
      if (typeof digest !== "string" || !bareDigestPattern.test(digest)) return undefined;
      return { artifact_name: inputs.artifact_name, image_tar_digest: digest };
    } catch {
      return undefined;
    }
  };

/**
 * @param {{ output: string, workspace: string, directory: string }} input
 * @returns {Promise<{ artifact_name: string, image_tar_digest: string } | undefined>}
 */
export const buildIsolatedArchive = createIsolatedArchiveBuilder();
