// The `Workspace E2E` commit status at one preview environment's head SHA.
//
// `readPreviewCommitStatus({ desired, githubToken, request })` reads the
// commit's statuses once and returns the newest `Workspace E2E` status as a
// frozen `{ id, state, description, target_url }`, with `id` a canonical
// decimal string; `null` when the complete list has no such status; and
// `undefined` on any doubt.
//
// `writePreviewCommitStatus({ desired, githubToken, statusToken, request,
// authorize, recheck, before, runId, kind, flows })` publishes one status and returns
// it, frozen in the same shape, once GitHub's reply and a fresh read agree.
// Any doubt returns `undefined`. It:
// 1. reads the statuses; the newest `Workspace E2E` status must equal
//    `before`, the snapshot the caller decided on (`null` for none), and the
//    new status must change its state, description or verified run link;
// 2. calls `authorize()`, which must return exactly `true`;
// 3. reads again; the `Workspace E2E` history must be unchanged;
// 4. requires a fresh decision from `recheck()` before starting the POST
//    timeout, then POSTs once and verifies the reply;
// 5. reads again: the newest `Workspace E2E` status must be the reply, with
//    the former history unchanged beneath it.
// `kind` is `passed` (success) or `failed` (failure) with a canonical flow
// selection other than `none`, or `skipped-none` (success) with `none`. The
// description comes from `formatE2EStatusDescription`, and `target_url` is
// this repository's `actions/runs/<runId>` page. The context is fixed.
//
// A list read must be one unpaginated page of fewer than 100 rows with valid,
// unique IDs, valid `created_at` values, newest first, and string contexts.
// Other contexts are ignored. A context equal to `Workspace E2E` apart from
// case, spacing, hyphens or underscores must be exactly `Workspace E2E`, by
// `github-actions[bot]`, with a GitHub status state, a bounded description and
// an `actions/runs/<id>` URL in this repository. Older such statuses may lack
// a description or URL; the newest may not.
//
// Inputs are copied once from plain own data properties, never through a
// proxy, before any I/O. Reads use only `githubToken`, the write only
// `statusToken`, and the caller-injected `request`; there is no live default.
// Nothing throws or logs, and no token or response value leaves this module.
// Whether the status may be written for this SHA at all (the PR's ownership
// of the head, siblings at the same SHA) is the caller's `authorize` decision.
import { isDeepStrictEqual, types } from "node:util";
import { formatE2EStatusDescription, summarizeCommitStatuses, WORKSPACE_E2E_STATUS_MAX_LENGTH } from "../workspace-e2e-flows/flows.mjs";
import { hasOnDemandSkipBlocker, WAITING_FOR_PREVIEW_DESCRIPTION } from "../workspace-e2e-flows/preview-skip.mjs";
import { readGitHubEvidence } from "./github-evidence.mjs";
import {
  accessTokenPattern,
  copyDataFields,
  distinctAccessTokens,
  evidenceDigest,
  isObject,
  isUtcTimestamp,
  parseJson,
  readBounded,
} from "./inventory-evidence.mjs";
import { canonicalDesired, requestableRef } from "./inventory-scope.mjs";
import { canonicalCoverageFlows } from "./preview-flow-coverage.mjs";
import { isGitHubIdString, isPositiveGitHubId, repository, repositoryId, shaPattern } from "./target.mjs";

const statusContext = "Workspace E2E";
const statusCreator = "github-actions[bot]";
const pageSize = 100;
const statusStates = new Set(["error", "failure", "pending", "success"]);
const kindStates = new Map([["passed", "success"], ["failed", "failure"], ["skipped-none", "success"]]);
export const previewStatusRunUrl = id => `https://github.com/${repository}/actions/runs/${id}`;
const runUrlPrefix = previewStatusRunUrl("");
const statusApi = `https://api.github.com/repos/${repository}/statuses/`;
const maxReplyBytes = 64 * 1024;
const requestTimeoutMs = 15_000;
const maxDataDepth = 8;

const statusFields = Object.freeze(["id", "state", "description", "target_url"]);
const readFields = Object.freeze(["desired", "githubToken", "request"]);
const writeFields = Object.freeze([
  "desired", "githubToken", "statusToken", "request", "authorize", "recheck", "before", "runId", "kind", "flows",
]);

/** A plain record copied once from exactly `names` own data fields, never through a proxy. */
const snapshot = (value, names) => (types.isProxy(value) ? undefined : copyDataFields(value, names));

/** Whether a value is a tree of plain records and arrays holding only data properties. */
const isPlainData = (value, depth = 0) => {
  if (typeof value !== "object" || value === null) return typeof value !== "function" && typeof value !== "symbol";
  if (depth > maxDataDepth || types.isProxy(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== (Array.isArray(value) ? Array.prototype : Object.prototype)) return false;
  const fields = Object.getOwnPropertyDescriptors(value);
  return Reflect.ownKeys(fields).every(
    (key) => typeof key === "string" && Object.hasOwn(fields[key], "value") &&
      ((Array.isArray(value) && key === "length") ||
        (fields[key].enumerable && isPlainData(fields[key].value, depth + 1))),
  );
};

const isRunUrl = (value) =>
  typeof value === "string" && value.startsWith(runUrlPrefix) && isGitHubIdString(value.slice(runUrlPrefix.length));

const isDescription = (value) =>
  typeof value === "string" && value.length > 0 && value.length <= WORKSPACE_E2E_STATUS_MAX_LENGTH &&
  !/[\u0000-\u001f\u007f]/.test(value);

const contextSpelling = (value) => value.trim().replace(/[\s_-]+/g, " ").toLowerCase();
const relevantSpelling = contextSpelling(statusContext);

/** The canonical environment's head SHA, or `undefined`. Synchronous. */
const desiredHead = (desired) => {
  if (!isPlainData(desired)) return undefined;
  const canonical = canonicalDesired(desired);
  if (!canonical || canonical.resources.repository_id !== String(repositoryId)) return undefined;
  const headSha = canonical.version.head_sha;
  if (!requestableRef(canonical.branch.head_ref) || !shaPattern.test(headSha)) return undefined;
  return headSha;
};

const readScope = (input) => {
  const copy = snapshot(input, readFields);
  if (!copy || typeof copy.request !== "function" ||
      typeof copy.githubToken !== "string" || !accessTokenPattern.test(copy.githubToken)) return undefined;
  const headSha = desiredHead(copy.desired);
  return headSha ? Object.freeze({ request: copy.request, githubToken: copy.githubToken, headSha }) : undefined;
};

/** A canonical `before` snapshot: `null`, or a copy of a status as the read returns it. */
const copyBefore = (value) => {
  if (value === null) return { value: null };
  const copy = snapshot(value, statusFields);
  if (!copy || !isGitHubIdString(copy.id) || typeof copy.state !== "string" || !statusStates.has(copy.state) ||
      !isDescription(copy.description) || !isRunUrl(copy.target_url)) return undefined;
  return { value: copy };
};

/** The validated, copied write, or `undefined`. Synchronous: no await before the copy. */
const writeScope = (input) => {
  const copy = snapshot(input, writeFields);
  if (!copy || typeof copy.request !== "function" || typeof copy.authorize !== "function" ||
      typeof copy.recheck !== "function" ||
      !distinctAccessTokens([copy.githubToken, copy.statusToken])) return undefined;
  const headSha = desiredHead(copy.desired);
  const before = copyBefore(copy.before);
  const { runId, kind, flows } = copy;
  const selection = canonicalCoverageFlows(flows);
  const state = typeof kind === "string" ? kindStates.get(kind) : undefined;
  if (!headSha || !before || !isGitHubIdString(runId) || !state || !selection ||
      (kind === "skipped-none") !== (selection.kind === "none")) return undefined;
  const description = formatE2EStatusDescription({ kind, flows });
  const target_url = previewStatusRunUrl(runId);
  if (!isDescription(description) || !isRunUrl(target_url)) return undefined;
  return Object.freeze({
    request: copy.request,
    authorize: copy.authorize,
    recheck: copy.recheck,
    githubToken: copy.githubToken,
    statusToken: copy.statusToken,
    headSha,
    before: before.value,
    status: Object.freeze({ state, target_url, description }),
    body: JSON.stringify({ state, target_url, description, context: statusContext }),
  });
};

/** A relevant row reduced to what is compared, or `undefined` when malformed. */
const relevantEntry = (row) => {
  if (row.context !== statusContext || !isObject(row.creator) || row.creator.login !== statusCreator ||
      typeof row.state !== "string" || !statusStates.has(row.state) ||
      (row.description !== null && !isDescription(row.description)) ||
      (row.target_url !== null && !isRunUrl(row.target_url))) return undefined;
  return { id: row.id, state: row.state, description: row.description, target_url: row.target_url, created_at: row.created_at };
};

/**
 * One complete read: the `Workspace E2E` history, newest first, and every
 * listed ID, or `undefined`.
 */
async function readHistory(scope) {
  const path = `commits/${scope.headSha}/statuses?per_page=${pageSize}`;
  const { body, paginated } = await readGitHubEvidence(scope.request, scope.githubToken, path);
  if (paginated || !Array.isArray(body) || body.length >= pageSize) return undefined;
  const ids = new Set();
  const relevant = [];
  let previous;
  for (const row of body) {
    if (!isObject(row) || !isPositiveGitHubId(row.id) || ids.has(row.id) ||
        !isUtcTimestamp(row.created_at) || typeof row.context !== "string") return undefined;
    const time = Date.parse(row.created_at);
    if (previous && (time > previous.time || (time === previous.time && row.id > previous.id))) return undefined;
    previous = { time, id: row.id };
    ids.add(row.id);
    if (contextSpelling(row.context) !== relevantSpelling) continue;
    const entry = relevantEntry(row);
    if (!entry) return undefined;
    relevant.push(entry);
  }
  const [newest] = relevant;
  if (newest && (newest.description === null || newest.target_url === null)) return undefined;
  return { relevant, ids };
}

const publicStatus = ({ id, state, description, target_url }) =>
  Object.freeze({ id: String(id), state, description, target_url });

const sameStatus = (entry, before) =>
  entry === undefined ? before === null : before !== null && isDeepStrictEqual(publicStatus(entry), { ...before });

/** The created status GitHub's reply names, as a history entry, or `undefined`. */
async function post(scope, history) {
  const url = statusApi + scope.headSha;
  const { request } = scope;
  let response;
  try {
    response = await request(url, {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${scope.statusToken}`,
        "Content-Type": "application/json",
        "User-Agent": "Deskohub-Workspace-Preview",
        "X-GitHub-Api-Version": "2026-03-10",
      },
      body: scope.body,
      redirect: "error",
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
  } catch {
    return undefined;
  }
  if (!(response instanceof Response)) return undefined;
  if (response.redirected || response.status !== 201 || (response.url !== "" && response.url !== url)) {
    await response.body?.cancel().catch(() => {});
    return undefined;
  }
  const reply = parseJson(await readBounded(response, maxReplyBytes, "status"), "status");
  if (!isObject(reply) || Object.hasOwn(reply, "error") || reply.context !== statusContext ||
      !isObject(reply.creator) || reply.creator.login !== statusCreator) return undefined;
  const { state, target_url, description } = scope.status;
  if (reply.state !== state || reply.target_url !== target_url || reply.description !== description ||
      !isPositiveGitHubId(reply.id) || history.ids.has(reply.id) || !isUtcTimestamp(reply.created_at)) return undefined;
  const [newest] = history.relevant;
  if (newest && Date.parse(reply.created_at) < Date.parse(newest.created_at)) return undefined;
  return { id: reply.id, state, description, target_url, created_at: reply.created_at };
}

// Keep the full reply (including GitHub's creation time) bound to the
// preceding Workspace history even when the visible verdict is identical.
function statusEvidence(row, preceding) {
  return Object.freeze({
    status: publicStatus(row),
    digest: evidenceDigest(row),
    beforeDigest: evidenceDigest(preceding),
  });
}

async function write(scope, beforeDigest) {
  const { before, status } = scope;
  if (before && before.state === status.state && before.description === status.description &&
      before.target_url === status.target_url) return undefined;
  const first = await readHistory(scope);
  if (!first || !sameStatus(first.relevant[0], before) ||
      (beforeDigest !== undefined && evidenceDigest(first.relevant) !== beforeDigest)) return undefined;
  const { authorize, recheck } = scope;
  if (await authorize() !== true) return undefined;
  const second = await readHistory(scope);
  if (!second || !isDeepStrictEqual(first.relevant, second.relevant)) return undefined;
  if (await recheck() !== true) return undefined;
  const created = await post(scope, second);
  if (!created) return undefined;
  const after = await readHistory(scope);
  if (!after || !isDeepStrictEqual(after.relevant, [created, ...second.relevant])) return undefined;
  return statusEvidence(created, second.relevant);
}

/**
 * @param {unknown} input `{ desired, githubToken, request }`.
 * @returns {Promise<Readonly<{ id: string, state: string, description: string, target_url: string }> | null | undefined>}
 */
export async function readPreviewCommitStatus(input) {
  return (await readPreviewStatusEvidence(input))?.before;
}

// Preserve outstanding failures and pending runs even if a newer status
// describes a different selection or merely restores an earlier verdict.
function permitsSkip(relevant) {
  const summary = summarizeCommitStatuses(relevant.map(row => ({
    ...row, context: statusContext, creator: { login: statusCreator },
  })));
  return !hasOnDemandSkipBlocker(summary) &&
    (summary.latestState !== "pending" || summary.latestDescription === WAITING_FOR_PREVIEW_DESCRIPTION);
}

export async function readPreviewStatusEvidence(input) {
  try {
    const scope = readScope(input);
    if (!scope) return undefined;
    const history = await readHistory(scope);
    if (!history) return undefined;
    // At most one page. Bind each relevant row to the exact preceding
    // history so neither an inserted status nor a missing one can count
    // as the result recorded by an earlier controller.
    const rows = history.relevant.map((row, index, relevant) =>
      statusEvidence(row, relevant.slice(index + 1)));
    return Object.freeze({ before: rows[0]?.status ?? null, history: Object.freeze(rows),
      digest: evidenceDigest(history.relevant), canSkip: permitsSkip(history.relevant) });
  } catch {
    return undefined;
  }
}

/**
 * @param {unknown} input See the module comment.
 * @returns {Promise<Readonly<{ id: string, state: string, description: string, target_url: string }> | undefined>}
 */
export async function writePreviewCommitStatus(input) {
  return (await publish(input))?.status;
}

// The controller also needs the immutable row for its receipt, and may
// write only over the complete history it reviewed.
export async function writePreviewStatusEvidence(input, beforeDigest) {
  if (typeof beforeDigest === "string") return publish(input, beforeDigest);
}

async function publish(input, beforeDigest) {
  try {
    const scope = writeScope(input);
    return scope ? await write(scope, beforeDigest) : undefined;
  } catch {
    return undefined;
  }
}
