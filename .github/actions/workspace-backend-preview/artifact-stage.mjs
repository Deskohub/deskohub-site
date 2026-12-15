// Stages one claimed preview image archive on trusted main.
//
// `stageClaimedArtifact` downloads the claimed build's artifact with
// `download_claimed_image` from the adjacent `artifact.py`, through that
// file's `claimed` CLI and its no-redirect opener, and returns the staged
// `image.tar` with its bare SHA-256. It binds the artifact name to the
// verified claim and the claimed generation, as `isolatedBuildInputs` names
// it, and takes only the artifact ID and digests from the build's upload.
//
// - Python is the system interpreter at a fixed root-owned path, run isolated
//   (`-I`) without a shell, with an environment holding nothing but fixed
//   locale and bytecode settings and the private directory. No proxy, ambient
//   credential or PATH lookup reaches it.
// - The token and inputs travel on stdin only; argv holds the fixed directory.
// - The run is bounded in time, and its stdout and stderr are discarded: a
//   provider message can hold a signed URL or a credential.
// - The output path is fixed under the caller's directory, and its bytes are
//   hashed again here before the result is returned.
//
// The caller supplies a freshly created, private, empty absolute directory
// and removes it recursively on every exit. Any doubt returns `undefined`;
// no provider output, token or other path reaches the caller. There is no
// retry.
import { spawn } from "node:child_process";
import { lstat, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  environmentIdPattern,
  previewEnvironmentId,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { decimalPattern } from "./build-record.mjs";
import { bareDigestPattern, verifyImageArchive } from "./image-archive.mjs";
import { accessTokenPattern, hasExactKeys, isObject } from "./inventory-evidence.mjs";
import { repositoryId, shaPattern } from "./target.mjs";


const stageTimeoutMs = 5 * 60_000;
const imageName = "image.tar";
const trustedPython = "/usr/bin/python3";
const artifactScript = fileURLToPath(new URL("./artifact.py", import.meta.url));

const runIdPattern = /^[1-9][0-9]{0,14}$/;
const artifactIdPattern = /^[1-9][0-9]{0,18}$/;
const artifactDigestPattern = /^(?:sha256:)?[0-9a-f]{64}$/;

const claimFields = [
  "repository_id",
  "environment_id",
  "pr_number",
  "workflow_id",
  "run_id",
  "run_attempt",
  "workflow_sha",
  "head_sha",
];
const uploadFields = ["artifact_id", "artifact_digest", "image_tar_digest"];

const strings = (value, keys) =>
  isObject(value) && hasExactKeys(value, keys) && keys.every((key) => typeof value[key] === "string");

/** A claim in the exact shape `verifyBuildAuthority` returns, on the first attempt. */
const validClaim = (claim) => {
  if (
    !strings(claim, claimFields) ||
    claim.repository_id !== String(repositoryId) ||
    !runIdPattern.test(claim.run_id) ||
    claim.run_attempt !== "1" ||
    !decimalPattern.test(claim.workflow_id) ||
    !shaPattern.test(claim.workflow_sha) ||
    !shaPattern.test(claim.head_sha) ||
    !environmentIdPattern.test(claim.environment_id)
  ) {
    return false;
  }
  try {
    return previewEnvironmentId({ repositoryId, prNumber: claim.pr_number }) === claim.environment_id;
  } catch {
    return false;
  }
};

const validUpload = (upload) =>
  strings(upload, uploadFields) &&
  artifactIdPattern.test(upload.artifact_id) &&
  artifactDigestPattern.test(upload.artifact_digest) &&
  bareDigestPattern.test(upload.image_tar_digest);

/** A directory, or regular executable file, that only root can write. */
const rootOnly = (stats, file) =>
  stats.uid === 0 && (stats.mode & 0o022) === 0 &&
  (file ? stats.isFile() && (stats.mode & 0o111) !== 0 : stats.isDirectory());

/**
 * The resolved system interpreter, when it and the immediate parent directories leading
 * to it only root can write; otherwise undefined.
 */
const resolvePython = async () => {
  try {
    const resolved = await realpath(trustedPython);
    const checks = [
      [await lstat(dirname(trustedPython)), false],
      [await lstat(dirname(resolved)), false],
      [await lstat(resolved), true],
    ];
    return checks.every(([stats, file]) => rootOnly(stats, file)) ? resolved : undefined;
  } catch {
    return undefined;
  }
};

/** A canonical regular file owned by this user or root that others cannot write. */
const trustedScript = async (path) => {
  try {
    if ((await realpath(path)) !== path) return false;
    const file = await lstat(path);
    return file.isFile() && (file.uid === process.getuid?.() || file.uid === 0) && (file.mode & 0o022) === 0;
  } catch {
    return false;
  }
};

/** The caller's canonical, empty directory, private to this user. */
const privateEmptyDirectory = async (directory) => {
  const uid = process.getuid?.();
  if (uid === undefined || typeof directory !== "string" || !isAbsolute(directory)) return false;
  try {
    if ((await realpath(directory)) !== directory) return false;
    const stats = await lstat(directory);
    return stats.isDirectory() && stats.uid === uid && (stats.mode & 0o077) === 0 &&
      (await readdir(directory)).length === 0;
  } catch {
    return false;
  }
};

/** Runs the interpreter once; resolves true only for a clean exit 0 in time. */
const runStage = (python, script, directory, input) =>
  new Promise((resolve) => {
    let child;
    try {
      child = spawn(python, ["-I", "-B", script, "claimed", directory], {
        cwd: directory,
        env: { LC_ALL: "C.UTF-8", PYTHONDONTWRITEBYTECODE: "1", PYTHONIOENCODING: "utf-8", TMPDIR: directory },
        shell: false,
        stdio: ["pipe", "ignore", "ignore"],
        timeout: stageTimeoutMs,
        killSignal: "SIGKILL",
        windowsHide: true,
      });
    } catch {
      resolve(false);
      return;
    }
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    child.on("error", () => resolve(false));
    child.on("close", (code, signal) => resolve(code === 0 && signal === null));
  });

/**
 * Builds a stager. Production uses `stageClaimedArtifact`; tests replace only
 * the CLI entry, never the interpreter checks or the inputs it receives.
 */
export const createArtifactStager = ({ script = artifactScript } = {}) =>
  async ({ claim, generation, upload, githubToken, directory } = {}) => {
    try {
      if (
        !validClaim(claim) ||
        typeof generation !== "string" ||
        !decimalPattern.test(generation) ||
        !validUpload(upload) ||
        typeof githubToken !== "string" ||
        !accessTokenPattern.test(githubToken) ||
        !(await privateEmptyDirectory(directory)) ||
        !(await trustedScript(script))
      ) {
        return undefined;
      }
      const python = await resolvePython();
      if (python === undefined) return undefined;
      const archiveDigest = upload.image_tar_digest;
      // The same names `download_claimed_image` documents, from the claim
      // and its generation; only the artifact ID and digests are the upload's.
      const input = JSON.stringify({
        ARTIFACT_DIGEST: upload.artifact_digest,
        ARTIFACT_ID: upload.artifact_id,
        BUILD_GENERATION: generation,
        GH_TOKEN: githubToken,
        GITHUB_RUN_ATTEMPT: claim.run_attempt,
        GITHUB_RUN_ID: claim.run_id,
        GITHUB_WORKFLOW_SHA: claim.workflow_sha,
        GIT_SHA: claim.head_sha,
        IMAGE_TAR_DIGEST: archiveDigest,
        PR_NUMBER: claim.pr_number,
      });
      if (!(await runStage(python, script, directory, input))) return undefined;

      const archive = join(directory, imageName);
      const entries = await readdir(directory);
      if (entries.length !== 1 || entries[0] !== imageName) return undefined;
      if (!(await verifyImageArchive(archive, archiveDigest))) return undefined;
      return { archive, archiveDigest };
    } catch {
      return undefined;
    }
  };

/**
 * @param {{
 *   claim: Record<string, string>,
 *   generation: string,
 *   upload: { artifact_id: string, artifact_digest: string, image_tar_digest: string },
 *   githubToken: string,
 *   directory: string,
 * }} input
 * @returns {Promise<{ archive: string, archiveDigest: string } | undefined>}
 */
const stage = createArtifactStager();
export async function stageClaimedArtifact(input) {
  return stage(input);
}
