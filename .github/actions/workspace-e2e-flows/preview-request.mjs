#!/usr/bin/env node
// @ts-check
// On-demand Workspace preview requests.
//
// `dispatch` runs in the PR sync workflow (pull_request_target). It reads the
// live PR and dispatches `workspace-preview-request.yml` on protected main
// whenever the live PR needs a preview, even on a title-only edit.
//
// `resolve` runs in that workflow. It trusts nothing from its dispatch inputs
// but their format: it checks its own trusted context, reads the live PR, and
// emits a validated request only for the exact requested head. It reads the
// PR again before emitting, so a request reflects live demand.
//
// `resolve` also derives the PR's environment identity from the shared
// `packages/workspace-cloud-run/src/preview-environment.mjs`, so its workflow
// checks out that directory from main as well.
//
// Neither command reads PR code, holds secrets or writes to a provider.
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parsePrBodyE2EFlows } from "./flows.mjs";
import { appendSummary, ghApiJson, runGhCapture } from "./gh.mjs";

export const PREVIEW_REQUEST_LABEL = "workspace-preview";
export const PREVIEW_REQUEST_SCHEMA = "workspace-preview-request/v1";
export const PREVIEW_REQUEST_WORKFLOW = "workspace-preview-request.yml";

const repositoryId = "1015951989";
const ownerId = "361691508";
const mainRef = "refs/heads/main";
const shaPattern = /^[0-9a-f]{40}$/;
const prNumberPattern = /^[1-9][0-9]{0,8}$/;
const maxResolveReads = 3;

/**
 * @typedef {import("./gh.mjs").Environment} Environment
 * @typedef {import("./gh.mjs").GitHubPullRequest} GitHubPullRequest
 * @typedef {import("./gh.mjs").GitHubRepository} GitHubRepository
 *
 * @typedef {object} PreviewRequest
 * @property {typeof PREVIEW_REQUEST_SCHEMA} schema
 * @property {string} request_id
 * @property {string} environment_key
 * @property {number} repository_id
 * @property {number} pr_number
 * @property {string} head_sha
 * @property {string} head_ref
 * @property {string} base_ref
 * @property {"preview" | "preview-and-e2e"} demand
 * @property {string} flows
 * @property {boolean} run_e2e
 *
 * @typedef {{ readonly ok: true, readonly request: PreviewRequest }
 *   | { readonly ok: false, readonly reason: string }} PreviewRequestDescription
 *
 * @typedef {{ readonly dispatch: true, readonly reason: string, readonly headSha: string | undefined }
 *   | { readonly dispatch: false, readonly reason: string }} PreviewRequestPlan
 */

class PreviewRequestError extends Error {}

/**
 * Reads the manual preview label. A malformed label list is `unknown`, never
 * absent. A `labeled` event names its label, so a read GitHub serves before
 * the label appears still counts it.
 * @param {GitHubPullRequest | null | undefined} pr
 * @param {string} [eventAction]
 * @param {string} [eventLabel]
 */
export const readPreviewLabel = (pr, eventAction = "", eventLabel = "") => {
  const labels = pr?.labels;
  if (!Array.isArray(labels)) return "unknown";
  const names = labels.map((label) => label?.name);
  if (!names.every((name) => typeof name === "string")) return "unknown";
  if (names.some((name) => name.toLowerCase() === PREVIEW_REQUEST_LABEL)) {
    return "present";
  }
  if (
    eventAction === "labeled" &&
    eventLabel.toLowerCase() === PREVIEW_REQUEST_LABEL
  ) {
    return "present";
  }
  return "absent";
};

/**
 * @param {GitHubRepository | null | undefined} repo
 * @param {Environment} env
 */
const fromRepository = (repo, env) =>
  String(repo?.id ?? "") === env.GITHUB_REPOSITORY_ID &&
  String(repo?.owner?.id ?? "") === env.GITHUB_REPOSITORY_OWNER_ID &&
  repo?.full_name === env.GITHUB_REPOSITORY;

// Keep this action self-contained in sparse checkouts. Only branch syntax
// is stable across requests. Git can expand @{-1} using the local reflog.
const maxCachedHeadRefs = 64;
/** @type {Set<string>} */
const verifiedHeadRefs = new Set();

/** @param {string} ref */
const validHeadRef = (ref) => {
  if (
    typeof ref !== "string" ||
    ref.length === 0 ||
    ref.length > 255 ||
    ref.startsWith("refs/") ||
    ref.includes("\0") ||
    ref.includes("@{")
  ) {
    return false;
  }
  if (verifiedHeadRefs.has(ref)) {
    verifiedHeadRefs.delete(ref);
    verifiedHeadRefs.add(ref);
    return true;
  }
  const result = spawnSync("git", ["check-ref-format", "--branch", ref], {
    stdio: "ignore",
  });
  if (result.error || result.status !== 0) {
    return false;
  }
  if (verifiedHeadRefs.size >= maxCachedHeadRefs) {
    const [oldestRef] = verifiedHeadRefs;
    if (oldestRef !== undefined) verifiedHeadRefs.delete(oldestRef);
  }
  verifiedHeadRefs.add(ref);
  return true;
};

/**
 * Decides what the live PR asks for. Returns `{ ok: true, request }`, or
 * `{ ok: false, reason }` for a PR that gets no preview request. A reason in
 * `unreadable` means the PR could not be verified rather than that it asked
 * for nothing.
 * @param {GitHubPullRequest | null | undefined} pr
 * @param {Environment} env
 * @param {{ eventAction?: string, eventLabel?: string }} [event]
 * @returns {PreviewRequestDescription}
 */
export const describePreviewRequest = (
  pr,
  env,
  { eventAction, eventLabel } = {}
) => {
  if (
    typeof pr?.number !== "number" ||
    !Number.isSafeInteger(pr.number) ||
    String(pr.number) !== String(env.PR_NUMBER) ||
    typeof pr.state !== "string" ||
    typeof pr.draft !== "boolean" ||
    typeof pr.user?.login !== "string" ||
    typeof pr.head?.ref !== "string" ||
    typeof pr.head?.sha !== "string" ||
    typeof pr.base?.ref !== "string"
  ) {
    return { ok: false, reason: "pr-unreadable" };
  }
  if (pr.state !== "open") return { ok: false, reason: "pr-closed" };
  if (pr.draft) return { ok: false, reason: "pr-draft" };
  if (!fromRepository(pr.base.repo, env) || pr.base.ref !== "main") {
    return { ok: false, reason: "pr-base-not-main" };
  }
  if (!fromRepository(pr.head.repo, env)) {
    return { ok: false, reason: "pr-not-internal" };
  }
  if (
    pr.user.login === "dependabot[bot]" ||
    pr.head.ref.startsWith("dependabot/")
  ) {
    return { ok: false, reason: "pr-dependabot" };
  }
  if (!shaPattern.test(pr.head.sha) || !validHeadRef(pr.head.ref)) {
    return { ok: false, reason: "pr-unreadable" };
  }
  if (["main", "e2e/nightly"].includes(pr.head.ref)) {
    return { ok: false, reason: "reserved-branch" };
  }
  const flows = parsePrBodyE2EFlows(pr.body ?? "");
  if (!flows.ok) return { ok: false, reason: "invalid-flows" };
  // Selected flows need a preview whatever the label says; with `none` the
  // label alone decides.
  if (!flows.runE2E) {
    const label = readPreviewLabel(pr, eventAction, eventLabel);
    if (label === "unknown") return { ok: false, reason: "labels-unreadable" };
    if (label === "absent") return { ok: false, reason: "no-demand" };
  }
  // The identity names the PR's environment and the exact head it builds.
  // Flows and the label decide only what runs on it, so editing them never
  // asks for another build of the same head.
  const prNumber = pr.number;
  return {
    ok: true,
    request: {
      schema: PREVIEW_REQUEST_SCHEMA,
      request_id: `pr-${prNumber}-${pr.head.sha}`,
      environment_key: `pr-${prNumber}`,
      repository_id: Number(env.GITHUB_REPOSITORY_ID),
      pr_number: prNumber,
      head_sha: pr.head.sha,
      head_ref: pr.head.ref,
      base_ref: pr.base.ref,
      demand: flows.runE2E ? "preview-and-e2e" : "preview",
      flows: flows.flows,
      run_e2e: flows.runE2E,
    },
  };
};

/**
 * @param {Environment} env
 * @param {string | undefined} prNumber
 */
const fetchPr = (env, prNumber) => {
  /** @type {import("./gh.mjs").GitHubRead<GitHubPullRequest | null>} */
  const read = ghApiJson([`repos/${env.GITHUB_REPOSITORY}/pulls/${prNumber}`]);
  return read.data;
};

/**
 * @param {Environment} env
 * @param {Readonly<Record<string, string>>} values
 */
const appendOutput = (env, values) => {
  if (!env.GITHUB_OUTPUT) return;
  appendFileSync(
    env.GITHUB_OUTPUT,
    Object.entries(values)
      .map(([key, value]) => `${key}=${value}\n`)
      .join(""),
    "utf8"
  );
};

/**
 * Any event in the PR group can replace a pending push. Always reconcile
 * live demand, even if this particular event did not change it.
 * @param {GitHubPullRequest | null | undefined} pr
 * @param {Environment} env
 * @returns {PreviewRequestPlan}
 */
export const planPreviewRequestDispatch = (pr, env) => {
  const action = env.EVENT_ACTION ?? "";
  const eventLabel = env.EVENT_LABEL ?? "";
  if (env.WORKSPACE_PREVIEW_MODE !== "on-demand") {
    return { dispatch: false, reason: "mode-off" };
  }
  if (
    (action === "labeled" || action === "unlabeled") &&
    eventLabel.toLowerCase() !== PREVIEW_REQUEST_LABEL
  ) {
    return { dispatch: false, reason: "other-label" };
  }
  const current = describePreviewRequest(pr, env, {
    eventAction: action,
    eventLabel,
  });
  if (!current.ok) {
    // A label list GitHub served malformed gets the trusted resolver's
    // fail-closed answer instead of a silent skip.
    return current.reason === "labels-unreadable"
      ? { dispatch: true, reason: current.reason, headSha: pr?.head?.sha }
      : { dispatch: false, reason: current.reason };
  }
  const { request } = current;
  return { dispatch: true, reason: request.demand, headSha: request.head_sha };
};

/** @param {Environment} env */
const runDispatch = (env) => {
  const prNumber = env.PR_NUMBER ?? "";
  if (!prNumberPattern.test(prNumber)) {
    throw new PreviewRequestError("PR number is invalid.");
  }
  if (env.WORKSPACE_PREVIEW_MODE !== "on-demand") {
    process.stdout.write("On-demand Workspace previews are off\n");
    return;
  }
  const pr = fetchPr(env, prNumber);
  if (!pr) throw new PreviewRequestError(`Could not read PR #${prNumber}.`);
  const plan = planPreviewRequestDispatch(pr, env);
  if (!plan.dispatch) {
    process.stdout.write(
      `No Workspace preview request for PR #${prNumber}: ${plan.reason}\n`
    );
    return;
  }
  const res = runGhCapture([
    "workflow",
    "run",
    PREVIEW_REQUEST_WORKFLOW,
    "--repo",
    env.GITHUB_REPOSITORY ?? "",
    "--ref",
    "main",
    "-f",
    `pr_number=${prNumber}`,
    "-f",
    `head_sha=${plan.headSha}`,
  ]);
  if (!res.ok) {
    throw new PreviewRequestError(
      `Could not request a Workspace preview for PR #${prNumber}.`
    );
  }
  appendSummary(
    `Requested a Workspace preview for PR #${prNumber} at \`${plan.headSha}\` (${plan.reason})`,
    env
  );
};

/**
 * Fails unless this is the reviewed request workflow on protected main.
 * @param {Environment} env
 */
export const requireTrustedContext = (env) => {
  if (
    env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    env.GITHUB_REPOSITORY_ID !== repositoryId ||
    env.GITHUB_REPOSITORY_OWNER_ID !== ownerId ||
    env.GITHUB_REF !== mainRef ||
    env.GITHUB_REF_PROTECTED !== "true" ||
    env.GITHUB_WORKFLOW_REF !==
      `${env.GITHUB_REPOSITORY}/.github/workflows/${PREVIEW_REQUEST_WORKFLOW}@${mainRef}` ||
    !shaPattern.test(env.GITHUB_WORKFLOW_SHA ?? "") ||
    env.GITHUB_WORKFLOW_SHA !== env.GITHUB_SHA
  ) {
    throw new PreviewRequestError(
      "Expected the reviewed preview request workflow on protected main."
    );
  }
  if (env.WORKSPACE_PREVIEW_MODE !== "on-demand") {
    throw new PreviewRequestError("On-demand Workspace previews are off.");
  }
  if (!prNumberPattern.test(env.PR_NUMBER ?? "")) {
    throw new PreviewRequestError("PR number is invalid.");
  }
  if (!shaPattern.test(env.HEAD_SHA ?? "")) {
    throw new PreviewRequestError("Expected a full lowercase head SHA.");
  }
};

/**
 * @param {Environment} env
 * @returns {PreviewRequestDescription}
 */
const describeLivePr = (env) => {
  const pr = fetchPr(env, env.PR_NUMBER);
  if (!pr) return { ok: false, reason: "pr-unreadable" };
  return describePreviewRequest(pr, env);
};

/**
 * @param {Environment} env
 * @returns {PreviewRequestDescription}
 */
const resolveOnce = (env) => {
  const described = describeLivePr(env);
  if (!described.ok) return described;
  if (described.request.head_sha !== env.HEAD_SHA) {
    return { ok: false, reason: "head-moved" };
  }
  return described;
};

const unreadableReasons = new Set(["pr-unreadable", "labels-unreadable"]);

/**
 * Reads until two consecutive reads agree, or reports `pr-changing`.
 * @param {Environment} env
 * @param {(env: Environment) => PreviewRequestDescription} read
 * @returns {PreviewRequestDescription}
 */
const readStable = (env, read) => {
  let previous = read(env);
  for (let attempt = 1; attempt < maxResolveReads; attempt += 1) {
    const current = read(env);
    if (JSON.stringify(current) === JSON.stringify(previous)) return current;
    previous = current;
  }
  return { ok: false, reason: "pr-changing" };
};

/**
 * Resolves the request from live reads until two consecutive reads agree, so
 * an edit landing during resolution never emits a request the PR no longer
 * makes.
 * @param {Environment} env
 * @param {(env: Environment) => PreviewRequestDescription} [read]
 */
export const resolvePreviewRequest = (env, read = resolveOnce) => {
  requireTrustedContext(env);
  return readStable(env, read);
};

/**
 * Rereads what the live PR asks for now, for a later stage to check a request
 * it was approved for before it acts. The result is the live description,
 * whatever head it names: pass it with the approved request to
 * `planPreviewEnvironment`, which compares them. It takes nothing from the
 * request but its PR number.
 * @param {Environment} env
 * @param {{ readonly pr_number?: number | string } | null | undefined} requested
 * @param {(env: Environment) => PreviewRequestDescription} [read]
 */
export const revalidatePreviewRequest = (
  env,
  requested,
  read = describeLivePr
) => {
  const prNumber = String(requested?.pr_number ?? "");
  if (!prNumberPattern.test(prNumber)) {
    return { ok: false, reason: "pr-unreadable" };
  }
  return readStable({ ...env, PR_NUMBER: prNumber }, read);
};

const environmentModule = new URL(
  "../../../packages/workspace-cloud-run/src/preview-environment.mjs",
  import.meta.url
);

/**
 * Adds the PR's environment identity to an accepted request.
 * @param {PreviewRequest} request
 */
export const withPreviewEnvironment = async (request) => {
  /** @type {typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs")} */
  const { desiredPreviewEnvironment } = await import(environmentModule.href);
  return { ...request, environment: desiredPreviewEnvironment(request) };
};

/** @param {Environment} env */
const runResolve = async (env) => {
  const resolved = resolvePreviewRequest(env);
  if (!resolved.ok) {
    appendOutput(env, { accepted: "false", reason: resolved.reason });
    appendSummary(
      `No Workspace preview request for PR #${env.PR_NUMBER}: ${resolved.reason}`,
      env
    );
    if (
      unreadableReasons.has(resolved.reason) ||
      resolved.reason === "pr-changing"
    ) {
      throw new PreviewRequestError(
        `Could not verify the preview request for PR #${env.PR_NUMBER}.`
      );
    }
    return;
  }
  const request = await withPreviewEnvironment(resolved.request);
  appendOutput(env, {
    accepted: "true",
    reason: request.demand,
    request: JSON.stringify(request),
    request_id: request.request_id,
    environment_key: request.environment_key,
    environment_id: request.environment.environment_id,
    image_tag: request.environment.version.image_tag,
    pr_number: String(request.pr_number),
    head_sha: request.head_sha,
    flows: request.flows,
    run_e2e: String(request.run_e2e),
  });
  appendSummary(
    `Workspace preview request \`${request.request_id}\`: ${request.demand} [flows: ${request.flows}]`,
    env
  );
};

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const command = process.argv[2];
    if (command === "dispatch") runDispatch(process.env);
    else if (command === "resolve") await runResolve(process.env);
    else throw new PreviewRequestError("Unknown preview request command.");
  } catch (error) {
    console.error(
      error instanceof PreviewRequestError
        ? error.message
        : "Preview request failed."
    );
    process.exitCode = 1;
  }
}
