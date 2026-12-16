// Low-level transfer of one claimed preview image archive to its PR's
// canonical Artifact Registry tag.
//
// Call only from trusted main after the build policy and a fresh checkpoint
// have passed; this adapter checks neither. It keeps the pilot
// publish-image.sh semantics:
//
// - a pinned crane binary at a trusted absolute path, run without a shell,
// - the destination rebuilt from `canonicalDesired`: the PR's own immutable
//   repository and head tag, never taken from input and never a shared one,
// - an isolated temporary DOCKER_CONFIG and a child environment holding
//   nothing but that private directory,
// - the access token on crane's stdin only, and
// - the archive transferred as is, never unpacked, loaded or run.
//
// The archive is copied into the private directory while it is hashed, so the
// bytes crane pushes are the bytes whose digest was checked. Any doubt returns
// `undefined`; no provider output, path or token reaches the caller. There is
// no retry.
import { runTool, trustedTool } from "./runner-tools.mjs";
import { bareDigestPattern, verifyImageArchive } from "./image-archive.mjs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { previewImageRegistry } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { accessTokenPattern, imageTagPattern } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";

/** The only registry host and project this adapter writes. */
const registryHost = "europe-west1-docker.pkg.dev";
const sandboxProject = "deskohub-workspace-sandbox";

export { maxArchiveBytes } from "./image-archive.mjs";
const maxOutputBytes = 4 * 1024;
const loginTimeoutMs = 60_000;
const pushTimeoutMs = 4 * 60_000;

/**
 * The PR's exact `<repository>:<tag>` destination and the `<repository>@`
 * prefix its pushed digest must carry, or undefined. The repository is the
 * PR's own, derived from its canonical environment ID on the fixed sandbox
 * host and project; there is no shared fallback.
 */
const destinationFor = (desired) => {
  const canonical = canonicalDesired(desired);
  if (!canonical) return undefined;
  const environmentId = canonical.environment_id;
  const tag = canonical.version.image_tag;
  let repository;
  try {
    repository = previewImageRegistry(environmentId).image;
  } catch {
    return undefined;
  }
  if (
    repository !== `${registryHost}/${sandboxProject}/${environmentId}-images/backend` ||
    canonical.resources.image_repository !== repository ||
    typeof tag !== "string" ||
    !imageTagPattern.test(tag) ||
    tag !== `${environmentId}-${canonical.version.head_sha}`
  ) {
    return undefined;
  }
  return { destination: `${repository}:${tag}`, digestPrefix: `${repository}@sha256:` };
};

/**
 * A crane binary at a canonical absolute path: a regular, owner-executable
 * file this user owns, in a directory nobody else can write.
 */
export const trustedCrane = (crane) => trustedTool(crane);

const runCrane = (crane, args, options) =>
  runTool(crane, args, { ...options, maxOutput: maxOutputBytes });

/**
 * Pushes the claimed archive to the PR's canonical tag.
 *
 * Returns the lowercase `sha256:<64 hex>` digest the registry reported for
 * exactly the PR's own repository, or undefined on any doubt.
 */
export async function pushClaimedImage({ desired, archive, archiveDigest, accessToken, crane } = {}) {
  const target = destinationFor(desired);
  if (
    !target ||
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

    const output = await runCrane(crane, ["push", copy, target.destination], {
      env,
      cwd: workspace,
      timeoutMs: pushTimeoutMs,
    });
    if (output === undefined) return undefined;
    const reference = output.endsWith("\n") ? output.slice(0, -1) : output;
    const prefix = target.digestPrefix;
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
