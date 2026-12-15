// Low-level transfer of one claimed preview image archive to its PR's
// canonical Artifact Registry tag.
//
// Call only from trusted main after the build policy and a fresh checkpoint
// have passed; this adapter checks neither. It keeps the pilot
// publish-image.sh semantics:
//
// - a pinned crane binary at a trusted absolute path, run without a shell,
// - the destination rebuilt from `canonicalDesired`, never taken from input,
// - an isolated temporary DOCKER_CONFIG and a child environment holding
//   nothing but that private directory,
// - the access token on crane's stdin only, and
// - the archive transferred as is, never unpacked, loaded or run.
//
// The archive is copied into the private directory while it is hashed, so the
// bytes crane pushes are the bytes whose digest was checked. Any doubt returns
// `undefined`; no provider output, path or token reaches the caller. There is
// no retry.
import { spawn } from "node:child_process";
import { bareDigestPattern, verifyImageArchive } from "./image-archive.mjs";
import { lstat, mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { previewEnvironmentImageRepository } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { accessTokenPattern } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";

/** The only registry host and repository this adapter writes. */
const registryHost = "europe-west1-docker.pkg.dev";
const repository = `${registryHost}/deskohub-workspace-sandbox/workspace-preview-environments/backend`;

export { maxArchiveBytes } from "./image-archive.mjs";
const maxOutputBytes = 4 * 1024;
const loginTimeoutMs = 60_000;
const pushTimeoutMs = 4 * 60_000;

const tagPattern = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** The exact `<repository>:<tag>` destination, or undefined. */
const destinationFor = (desired) => {
  const canonical = canonicalDesired(desired);
  if (
    !canonical ||
    previewEnvironmentImageRepository !== repository ||
    canonical.resources.image_repository !== repository ||
    typeof canonical.version.image_tag !== "string" ||
    !tagPattern.test(canonical.version.image_tag)
  ) {
    return undefined;
  }
  return `${repository}:${canonical.version.image_tag}`;
};

/** Not writable by anyone but this user (or root, for system directories). */
const privatelyOwned = (stats, uid) =>
  (stats.uid === uid || stats.uid === 0) && (stats.mode & 0o022) === 0;

/**
 * A crane binary at a canonical absolute path: a regular, owner-executable
 * file this user owns, in a directory nobody else can write.
 */
export const trustedCrane = async (crane) => {
  if (typeof crane !== "string" || !isAbsolute(crane)) return false;
  const uid = process.getuid?.();
  if (uid === undefined) return false;
  try {
    if ((await realpath(crane)) !== crane) return false;
    const file = await lstat(crane);
    if (!file.isFile() || file.uid !== uid || (file.mode & 0o022) !== 0 || (file.mode & 0o100) === 0) {
      return false;
    }
    const parent = await stat(dirname(crane));
    return parent.isDirectory() && privatelyOwned(parent, uid);
  } catch {
    return false;
  }
};

/**
 * Runs crane once without a shell. Resolves to its stdout when it exits 0 with
 * at most `maxOutputBytes` of output, otherwise undefined. Stderr is discarded:
 * a provider message can hold an origin or a credential.
 */
const runCrane = (crane, args, { env, cwd, input, timeoutMs }) =>
  new Promise((resolve) => {
    let child;
    try {
      child = spawn(crane, args, {
        cwd,
        env,
        shell: false,
        stdio: ["pipe", "pipe", "ignore"],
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
    child.stdout.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxOutputBytes) {
        overflow = true;
        child.kill("SIGKILL");
        return;
      }
      chunks.push(chunk);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
    child.on("error", () => resolve(undefined));
    child.on("close", (code, signal) => {
      resolve(code === 0 && signal === null && !overflow ? Buffer.concat(chunks).toString("utf8") : undefined);
    });
  });

/**
 * Pushes the claimed archive to the PR's canonical tag.
 *
 * Returns the lowercase `sha256:<64 hex>` digest the registry reported for
 * exactly the canonical repository, or undefined on any doubt.
 */
export async function pushClaimedImage({ desired, archive, archiveDigest, accessToken, crane } = {}) {
  const destination = destinationFor(desired);
  if (
    !destination ||
    typeof archive !== "string" ||
    !isAbsolute(archive) ||
    typeof archiveDigest !== "string" ||
    !bareDigestPattern.test(archiveDigest) ||
    typeof accessToken !== "string" ||
    !accessTokenPattern.test(accessToken) ||
    !(await trustedCrane(crane))
  ) {
    return undefined;
  }

  let workspace;
  let digest;
  try {
    workspace = await mkdtemp(join(tmpdir(), "claimed-image-"));
    const dockerConfig = join(workspace, "docker");
    const home = join(workspace, "home");
    const copy = join(workspace, "image.tar");
    await mkdir(dockerConfig, { mode: 0o700 });
    await mkdir(home, { mode: 0o700 });
    if (!(await verifyImageArchive(archive, archiveDigest, copy))) return undefined;

    // Nothing from this process's environment: no proxy, no ambient Docker or
    // Google credentials, no PATH lookup.
    const env = { DOCKER_CONFIG: dockerConfig, HOME: home, TMPDIR: workspace };
    const login = await runCrane(
      crane,
      ["auth", "login", registryHost, "--username", "oauth2accesstoken", "--password-stdin"],
      { env, cwd: workspace, input: accessToken, timeoutMs: loginTimeoutMs },
    );
    if (login === undefined) return undefined;

    const output = await runCrane(crane, ["push", copy, destination], {
      env,
      cwd: workspace,
      timeoutMs: pushTimeoutMs,
    });
    if (output === undefined) return undefined;
    const reference = output.endsWith("\n") ? output.slice(0, -1) : output;
    const prefix = `${repository}@sha256:`;
    const hex = reference.startsWith(prefix) ? reference.slice(prefix.length) : undefined;
    if (hex === undefined || !bareDigestPattern.test(hex)) return undefined;
    digest = `sha256:${hex}`;
  } catch {
    digest = undefined;
  } finally {
    if (workspace !== undefined) {
      try {
        await rm(workspace, { recursive: true, force: true, maxRetries: 2 });
      } catch {
        // A credential may remain on disk: refuse the result.
        digest = undefined;
      }
    }
  }
  return digest;
}
