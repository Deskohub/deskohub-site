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
import { privateEmptyDirectory, runTool, trustedTool } from "./runner-tools.mjs";
import { lstat, mkdir, readdir, realpath, rm } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { candidateName, candidateDockerfile, imageTag, readBuildHandoff } from "./build-inputs.mjs";
import { bareDigestPattern, imageArchiveDigest, maxArchiveBytes } from "./image-archive.mjs";
import { shaPattern } from "./target.mjs";

const productionTools = Object.freeze({ git: "/usr/bin/git", docker: "/usr/bin/docker" });
const defaultTimeouts = Object.freeze({ git: 30_000, build: 45 * 60_000, save: 10 * 60_000 });

const archiveName = "image.tar";
const toolHomeName = "tool-home";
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
      if (
        !(await realDirectory(workspace)) ||
        !(await privateEmptyDirectory(directory)) || within(workspace, directory) || within(directory, workspace) ||
        !(await trustedTool(tools.git, { allowRoot: true })) ||
        !(await trustedTool(tools.docker, { allowRoot: true }))
      ) {
        return undefined;
      }
      const checkout = await ownCheckout(workspace);
      if (checkout === undefined || !(await normalDockerfile(workspace, candidateDockerfile.split("/")))) return undefined;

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
      const head = await runTool(tools.git, ["rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"], gitOptions);
      if (head !== `${inputs.checkout_sha}\n`) return undefined;
      // Docker sees the working tree, including files Git would normally ignore.
      const status = await runTool(tools.git, ["status", "--porcelain=v1", "--ignored", "--untracked-files=all"], gitOptions);
      if (status !== "") return undefined;

      const docker = {
        env: { ...base, DOCKER_CONFIG: dockerConfig, DOCKER_CLI_HINTS: "false", BUILDX_NO_DEFAULT_ATTESTATIONS: "1" },
      };
      const built = await runTool(tools.docker, inputs.buildx_args, { ...docker, cwd: workspace, timeoutMs: timeouts.build });
      if (built === undefined) return undefined;
      const archive = join(directory, archiveName);
      const saved = await runTool(tools.docker, ["image", "save", "--output", archive, imageTag], {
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
