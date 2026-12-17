// Which requested Workspace E2E flows one exact preview target still needs.
//
// `planPreviewCoverage({ target, flows, runs })` is a pure plan for an
// offline trusted caller. It performs no I/O. The caller supplies:
// - `target`: exactly `{ environment_id, pr_number, head_sha, deployment_id,
//   generation }`, all strings: this repository's canonical environment ID
//   for the PR, a canonical decimal PR number, a full lowercase head SHA, a
//   `dpl_…` deployment and the 64-hex runtime generation;
// - `flows`: the canonical selection string, `all`, `none` or an ordered
//   subset as `parseFlowsInput` formats it;
// - `runs`: independently verified run evidence from protected jobs, the
//   latest observed attempt of each run, newest first. Each run is exactly
//   `{ target, run_id, run_attempt, flows, state }`, with a target of the
//   same shape, canonical decimal run ID and attempt, a canonical flow
//   selection other than `none`, and a state of `passed`, `failed`,
//   `running` or `superseded`. Status descriptions are never evidence.
//
// Every input is copied once from plain own data properties; no getter or
// proxy trap runs. Any doubt (a malformed, duplicated, noncanonical or
// unexpected value) returns `{ state: "unknown" }`. It never throws.
//
// Only runs whose target matches all five fields count; other valid targets,
// such as an older generation on the same head, are ignored. Superseded
// runs never count. The plan, in order:
// - `none` selected: `{ state: "preview-only" }`, whatever ran before;
// - a matching run still running: `{ state: "wait" }`, because a new
//   dispatch would cancel it;
// - the newest passed or failed matching run that includes a requested flow
//   decides it. Any decided failure: `{ state: "rerun-required", flows }`
//   with the canonical failed subset, left to the caller to rerun;
// - otherwise `{ state: "covered" }`, or `{ state: "missing", flows }` with
//   the canonical subset no run covers.
import { types } from "node:util";
import { previewEnvironmentId } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { diffFlowIds, parseFlowsInput, parseFlowTokens } from "../workspace-e2e-flows/flows.mjs";
import { hexDigestPattern } from "./immutable-record.mjs";
import { copyDataFields, denseDataArray } from "./inventory-evidence.mjs";
import { deploymentPattern, prNumberPattern, repositoryId, shaPattern } from "./target.mjs";

export const maxPreviewCoverageRuns = 1000;

const targetFields = Object.freeze(["environment_id", "pr_number", "head_sha", "deployment_id", "generation"]);
const runFields = Object.freeze(["target", "run_id", "run_attempt", "flows", "state"]);
const inputFields = Object.freeze(["target", "flows", "runs"]);
const runStates = new Set(["passed", "failed", "running", "superseded"]);
const runNumberPattern = /^[1-9][0-9]{0,15}$/;

const unknown = () => ({ state: "unknown" });

/** A plain record's own data fields, exactly `names`, never through a proxy. */
const snapshot = (value, names) => {
  if (types.isProxy(value)) return undefined;
  return copyDataFields(value, names);
};

/** The elements of a plain, dense array of at most `limit` data elements. */
const snapshotArray = (value, limit) => types.isProxy(value) ? undefined : denseDataArray(value, limit);

/** The selected flow IDs of a canonical selection string, or `undefined`. */
export const canonicalCoverageFlows = (value) => {
  if (typeof value !== "string") return undefined;
  const parsed = parseFlowsInput(value);
  return parsed.ok && parsed.flows === value ? parsed : undefined;
};

const isRunNumber = (value) =>
  typeof value === "string" && runNumberPattern.test(value) && Number.isSafeInteger(Number(value));

const isEnvironmentOf = (environmentId, prNumber) => {
  try {
    return environmentId === previewEnvironmentId({ repositoryId, prNumber });
  } catch {
    return false;
  }
};

export const copyCoverageTarget = (value) => {
  const copy = snapshot(value, targetFields);
  if (!copy || targetFields.some((field) => typeof copy[field] !== "string")) return undefined;
  const { environment_id, pr_number, head_sha, deployment_id, generation } = copy;
  if (
    !prNumberPattern.test(pr_number) ||
    !isEnvironmentOf(environment_id, pr_number) ||
    !shaPattern.test(head_sha) ||
    !deploymentPattern.test(deployment_id) ||
    !hexDigestPattern.test(generation)
  ) {
    return undefined;
  }
  return copy;
};

const sameTarget = (left, right) => targetFields.every((field) => left[field] === right[field]);

const canonicalRun = (value) => {
  const copy = snapshot(value, runFields);
  if (!copy) return undefined;
  const target = copyCoverageTarget(copy.target);
  const selection = canonicalCoverageFlows(copy.flows);
  if (
    !target ||
    !selection ||
    selection.kind === "none" ||
    !isRunNumber(copy.run_id) ||
    !isRunNumber(copy.run_attempt) ||
    typeof copy.state !== "string" ||
    !runStates.has(copy.state)
  ) {
    return undefined;
  }
  return { target, runId: copy.run_id, flows: selection.selected, state: copy.state };
};

/** The canonical selection string of a non-empty list of flow IDs. */
const formatFlows = (ids) => parseFlowTokens(ids).flows;

const plan = (input) => {
  const copy = snapshot(input, inputFields);
  if (!copy) return unknown();
  const target = copyCoverageTarget(copy.target);
  const selection = canonicalCoverageFlows(copy.flows);
  const elements = snapshotArray(copy.runs, maxPreviewCoverageRuns);
  if (!target || !selection || !elements) return unknown();

  const runs = [];
  const runIds = new Set();
  for (const element of elements) {
    const run = canonicalRun(element);
    if (!run || runIds.has(run.runId)) return unknown();
    runIds.add(run.runId);
    runs.push(run);
  }

  if (selection.kind === "none") return { state: "preview-only" };

  const matching = runs.filter((run) => sameTarget(run.target, target));
  if (matching.some((run) => run.state === "running")) return { state: "wait" };

  const passed = [];
  const failed = [];
  for (const flow of selection.selected) {
    const decisive = matching.find(
      (run) => (run.state === "passed" || run.state === "failed") && run.flows.includes(flow)
    );
    if (decisive?.state === "passed") passed.push(flow);
    if (decisive?.state === "failed") failed.push(flow);
  }
  if (failed.length > 0) return { state: "rerun-required", flows: formatFlows(failed) };

  const missing = diffFlowIds(selection.selected, passed);
  return missing.length === 0 ? { state: "covered" } : { state: "missing", flows: formatFlows(missing) };
};

/**
 * @param {unknown} input `{ target, flows, runs }` from a trusted caller.
 * @returns {Readonly<
 *   | { state: "unknown" | "preview-only" | "wait" | "covered" }
 *   | { state: "rerun-required" | "missing", flows: string }
 * >}
 */
export const planPreviewCoverage = (input) => {
  try {
    return Object.freeze(plan(input));
  } catch {
    return Object.freeze(unknown());
  }
};
