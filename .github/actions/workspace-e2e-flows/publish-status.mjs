#!/usr/bin/env node
// @ts-check
/**
 * Coordinated status reconciler and CAS publisher for `Workspace E2E`.
 *
 * Every writer that can publish `Workspace E2E` (`publish-final-status`,
 * `publish-status-without-run`, and `sync-pr-e2e-flows`) runs through this
 * helper so that:
 * 1. Success requires affirmative live evidence of PR head, valid `## E2E flows`,
 *    the current Vercel deployment's current status (never falling through from
 *    an unresolved deployment or treating lookup failure as valid), readable
 *    head commit-status history, and un-invalidated flow coverage. A backend
 *    pilot also needs a proof tied to its PR, commit, and current deployment.
 * 2. Restored passes use `Protected preview E2E restored` (`kind: "restored"`)
 *    rather than `Protected preview E2E passed`, so persisted tentative writes
 *    from a restoration can never be mistaken by a subsequent process for a
 *    real `test-e2e` run result.
 * 3. Every `success` write (and every mutable metadata failure write) performs
 *    post-write verification against fresh PR, deployment, and commit-status
 *    reads while excluding all tentative writes from this process. A tentative
 *    `success` is NEVER left in place unless post-write verification
 *    affirmatively confirms it; otherwise the applicable pending, undo, or
 *    failure decision is published (preserving any `dispatchAction` and
 *    preserving the active run's original `target_url` when restoring pending).
 * 4. Outgoing carried (`same-tree-passed`) statuses filter out every flow that
 *    failed or is actively running on the head SHA so a carried status never
 *    advertises a head-failed or in-flight flow.
 * 5. Delayed no-run failures only reconcile into success when their preserved
 *    `STATUS_REASON` is explicitly a reconcilable metadata or deployment-state
 *    reason (`invalid-pr-flows`, `manual-none-conflict`, `deployment-failed`,
 *    `deployment-skipped`), never clearing exact-preview resolution errors from
 *    an unrelated deployment.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { classifyPullRequestTarget } from "../workspace-backend-preview/target.mjs";
import {
  classifyE2EStatusDescription,
  diffFlowIds,
  findCoveringCarriedSource,
  formatE2EStatusDescription,
  parseFlowsInput,
  parsePrBodyE2EFlows,
  summarizeCommitStatuses,
  unionFlowIds,
  WORKSPACE_E2E_FLOW_IDS,
  WORKSPACE_E2E_SUPERSEDED_DESCRIPTION,
} from "./flows.mjs";
import { appendSummary, ghApiJson, runGhCapture } from "./gh.mjs";
import { PREVIEW_REQUEST_LABEL, readPreviewLabel } from "./preview-request.mjs";
import {
  BACKEND_PREVIEW_CLASSIFICATION_UNAVAILABLE,
  DEPLOYMENT_UNAVAILABLE_DESCRIPTION,
  hasOnDemandSkipBlocker,
  INVALID_FLOWS_DESCRIPTION,
  ON_DEMAND_FLOWS_PREVIEW_REQUIRED,
  ON_DEMAND_LABEL_PREVIEW_REQUIRED,
  PR_UNAVAILABLE_DESCRIPTION,
  RACE_FAILURE_DESCRIPTION,
  STATUSES_UNAVAILABLE_DESCRIPTION,
  WAITING_FOR_PREVIEW_DESCRIPTION,
} from "./preview-skip.mjs";

/**
 * @typedef {import("./flows.mjs").CommitStatusFlowSummary} CommitStatusFlowSummary
 * @typedef {import("./flows.mjs").GitHubCommitStatusRecord} GitHubCommitStatusRecord
 * @typedef {import("./flows.mjs").ParsedE2EFlowsResult} ParsedE2EFlowsResult
 * @typedef {import("./flows.mjs").WorkflowE2EFlowId} WorkflowE2EFlowId
 * @typedef {import("./gh.mjs").GitHubPullRequest} GitHubPullRequest
 *
 * @typedef {GitHubPullRequest & { readonly head: import("./gh.mjs").GitHubBranch }} EligiblePullRequest
 *
 * @typedef {object} GitHubDeployment
 * @property {number} [id]
 * @property {{ readonly login?: string } | null} [creator]
 *
 * @typedef {object} GitHubDeploymentStatus
 * @property {string} [state]
 * @property {string | null} [description]
 * @property {string | null} [environment_url]
 *
 * @typedef {object} GitHubPullRequestCommit
 * @property {string} [sha]
 * @property {{ readonly tree?: { readonly sha?: string } }} [commit]
 *
 * @typedef {object} DeploymentState
 * @property {"failed" | "pending" | "skipped" | "success" | "unavailable"} state
 * @property {string} previewUrl
 * @property {boolean} absent
 * @property {(expectedOutcome: string, expectedTag: string) => boolean} matchesExactPreview
 *
 * @typedef {"not-required" | "pilot-owned" | "required" | "unavailable"} BackendPreviewRequirement
 *
 * One fresh read of everything a status decision depends on.
 * @typedef {object} StatusSnapshot
 * @property {boolean} prOk
 * @property {GitHubPullRequest | null | undefined} pr
 * @property {boolean} statusesOk
 * @property {GitHubCommitStatusRecord[]} statuses
 * @property {DeploymentState} deployment
 *
 * What a completed pilot run adds to its snapshot once its proof is found.
 * @typedef {object} PilotProof
 * @property {ParsedE2EFlowsResult} selection
 * @property {string} [target]
 * @property {string} [generation]
 * @property {string} [liveGeneration]
 *
 * @typedef {object} StatusPost
 * @property {string} state
 * @property {string} description
 * @property {string | null} [targetUrl]
 *
 * @typedef {object} PostDecisionDetails
 * @property {undefined} [skipPost]
 * @property {undefined} [satisfiedSuccess]
 * @property {undefined} [reinstateDecision]
 * @property {undefined} [undoDecision]
 * @property {boolean} [verifyAfterPost]
 * @property {string} [verifiedGeneration]
 * @property {string} [restorePendingDescription]
 * @property {string} [restorePendingTargetUrl]
 * @property {string} [invalidPrError]
 * @property {{ readonly sha: string, readonly url: string, readonly ref: string, readonly flows: string }} [dispatchAction]
 *
 * @typedef {object} SkipDecision
 * @property {true} skipPost
 * @property {undefined} [state]
 * @property {undefined} [description]
 * @property {undefined} [targetUrl]
 * @property {undefined} [invalidPrError]
 * @property {undefined} [dispatchAction]
 * @property {boolean} [satisfiedSuccess]
 * @property {string} [verifiedGeneration]
 * @property {StatusPost} [reinstateDecision]
 * @property {StatusPost} [undoDecision]
 * @property {string} [restorePendingDescription]
 * @property {string} [restorePendingTargetUrl]
 *
 * @typedef {(StatusPost & PostDecisionDetails) | SkipDecision} StatusDecision
 */

const DEPLOYMENT_FAILED_DESCRIPTION =
  "Vercel preview deployment failed; fix or redeploy it to run E2E";
const BACKEND_PREVIEW_CONTEXT = "Workspace backend preview";
const BACKEND_PREVIEW_FLOW = "email-campaigns";
const BACKEND_PREVIEW_FLOW_REQUIRED =
  "Add email-campaigns to the pilot E2E flows before dispatch";
const BACKEND_PREVIEW_DEPLOYMENT_REQUIRED =
  "Deploy the exact protected Vercel preview before running the backend pilot";
const BACKEND_PREVIEW_PROOF_REQUIRED =
  "Run email-campaigns E2E against this Workspace backend preview";
const PREVIEW_ENVIRONMENT =
  process.env.PREVIEW_ENVIRONMENT || "Preview – deskohub-workspace-site";
const MAX_CAS_ATTEMPTS = 3;

const RECONCILABLE_NO_RUN_REASONS = new Set([
  "invalid-pr-flows",
  "manual-none-conflict",
  "deployment-failed",
  "deployment-skipped",
]);

const repoSlug = process.env.GITHUB_REPOSITORY ?? "";
const repoApi = `repos/${repoSlug}`;
const runUrl = `${process.env.GITHUB_SERVER_URL ?? ""}/${repoSlug}/actions/runs/${process.env.GITHUB_RUN_ID ?? ""}`;
const pilotPrNumber = process.env.PILOT_PR_NUMBER ?? "";
// Trusted repository variable. Anything but this exact value keeps the
// default always-built preview behaviour.
const onDemandPreviews = process.env.WORKSPACE_PREVIEW_MODE === "on-demand";

/**
 * @template Data
 * @typedef {import("./gh.mjs").GitHubRead<Data>} GitHubRead
 */

/** @type {(prNumber: string) => GitHubRead<GitHubPullRequest | null>} */
const fetchPr = (prNumber) => ghApiJson([`${repoApi}/pulls/${prNumber}`]);

/** @type {(sha: string) => GitHubRead<GitHubCommitStatusRecord[]>} */
const fetchCommitStatuses = (sha) =>
  ghApiJson([`${repoApi}/commits/${sha}/statuses?per_page=100`], {
    slurp: true,
  });

/** @type {(prNumber: string) => GitHubRead<GitHubPullRequestCommit[]>} */
const fetchPrCommits = (prNumber) =>
  ghApiJson([`${repoApi}/pulls/${prNumber}/commits?per_page=100`], {
    slurp: true,
  });

/** @type {(sha: string) => GitHubRead<GitHubPullRequest[]>} */
const fetchCommitPulls = (sha) =>
  ghApiJson([`${repoApi}/commits/${sha}/pulls?per_page=100`], {
    slurp: true,
  });

/**
 * @param {GitHubPullRequest | null | undefined} pr
 * @returns {pr is EligiblePullRequest}
 */
const isEligibleInternalPr = (pr) =>
  pr?.state === "open" &&
  pr?.draft === false &&
  pr?.head?.repo?.full_name === repoSlug &&
  pr?.user?.login !== "dependabot[bot]" &&
  !String(pr?.head?.ref ?? "").startsWith("dependabot/");

/**
 * @param {string} sha
 * @param {string} prNumber
 */
const createSingleEligiblePrChecker = (sha, prNumber) => {
  let checked = false;
  let result = false;
  return () => {
    if (checked) return result;
    checked = true;
    if (!prNumber) {
      result = false;
      return false;
    }
    const pullsRes = fetchCommitPulls(sha);
    if (!pullsRes.ok || !Array.isArray(pullsRes.data)) {
      result = false;
      return false;
    }
    const eligible = pullsRes.data.filter(
      (entry) =>
        isEligibleInternalPr(entry) && String(entry?.head?.sha ?? "") === sha
    );
    result =
      eligible.length === 1 &&
      String(eligible[0]?.number ?? "") === String(prNumber);
    return result;
  };
};

/** @param {string | null | undefined} url */
const normalizePreviewUrl = (url) => String(url ?? "").replace(/\/+$/, "");

/** @param {string} url */
const previewUrlDigest = (url) =>
  createHash("sha256").update(normalizePreviewUrl(url)).digest("hex");

/** @param {string} url */
const previewUrlTag = (url) => previewUrlDigest(url).slice(0, 8);

/** @param {string} generation */
const backendProofDescription = (generation) =>
  `Workspace backend preview E2E passed for PR #${pilotPrNumber} [${generation}]`;

/** @param {string} path */
const readPilotRun = (path) => {
  const result = ghApiJson([path]);
  return result.ok ? result.data : undefined;
};

/**
 * @param {string} prNumber
 * @param {string} sha
 * @returns {Promise<BackendPreviewRequirement>}
 */
const readBackendPreviewRequirement = async (prNumber, sha) => {
  if (!pilotPrNumber) return "not-required";
  const isPilot = prNumber === pilotPrNumber;
  if (!isPilot) {
    // The required status is shared by every PR with this head commit.
    const pilot = fetchPr(pilotPrNumber);
    if (!pilot.ok || !pilot.data) return "unavailable";
    if (!isEligibleInternalPr(pilot.data) || pilot.data.head.sha !== sha) {
      return "not-required";
    }
  }
  /**
   * Use the publisher's GitHub reader for the classifier's API requests.
   * @param {string | URL} url
   */
  const request = async (url) => {
    const { pathname, search } = new URL(url);
    const result = ghApiJson([`${pathname.slice(1)}${search}`]);
    return { ok: result.ok, json: async () => result.data };
  };
  try {
    const { backendRequired } = await classifyPullRequestTarget(
      { operation: "deploy", number: Number(pilotPrNumber), sha },
      process.env,
      // target.mjs reads only `ok` and `json()`. It isn't annotated yet, so
      // TypeScript infers the whole of `fetch` from its parameter's default.
      /** @type {typeof fetch} */ (/** @type {unknown} */ (request))
    );
    if (!backendRequired) return "not-required";
    return isPilot ? "required" : "pilot-owned";
  } catch {
    return "unavailable";
  }
};

/**
 * @param {{ readonly backendPreviewRequirement: BackendPreviewRequirement, readonly deployment: DeploymentState }} snapshot
 * @param {ParsedE2EFlowsResult} parsedPr
 * @param {boolean} [hasLiveProof]
 */
const backendPreviewBlock = (snapshot, parsedPr, hasLiveProof = false) => {
  if (snapshot.backendPreviewRequirement === "not-required") return null;
  if (snapshot.backendPreviewRequirement === "unavailable") {
    return BACKEND_PREVIEW_CLASSIFICATION_UNAVAILABLE;
  }
  if (!(parsedPr.ok && parsedPr.selected.includes(BACKEND_PREVIEW_FLOW))) {
    return BACKEND_PREVIEW_FLOW_REQUIRED;
  }
  if (snapshot.deployment.state !== "success") {
    return BACKEND_PREVIEW_DEPLOYMENT_REQUIRED;
  }
  // A historical result cannot prove that the generation still exists. Only
  // the trusted completion workflow can supply a fresh verified binding.
  return hasLiveProof ? null : BACKEND_PREVIEW_PROOF_REQUIRED;
};

const PREVIEW_MISMATCH_TAG_PATTERN =
  /^No Vercel deployment record matches this preview yet.*\[preview:\s*(success|skipped|failed):([0-9a-f]{8})\]$/;

/**
 * @param {GitHubDeploymentStatus | null | undefined} status
 * @param {string} expectedOutcome
 */
const deploymentStatusMatchesOutcome = (status, expectedOutcome) => {
  if (expectedOutcome === "skipped") {
    return (
      status?.state === "inactive" &&
      status?.description === "Skipped - Not affected"
    );
  }
  if (expectedOutcome === "failed") {
    return status?.state === "failure" || status?.state === "error";
  }
  if (expectedOutcome === "success") {
    return status?.state === "success";
  }
  return false;
};

/**
 * Scans `Workspace E2E` commit statuses from newest to oldest for any
 * unresolved exact-preview or target-resolution failure.
 *
 * - Tagged preview mismatches (`[preview: <outcome>:<tag>]`) are NEVER cleared
 *   by an unrelated `skipped-none`, `passed`, or `carried-passed` status (for
 *   example from a delayed publisher for an older preview on the same SHA);
 *   they clear ONLY when a GitHub deployment record on this SHA satisfies the
 *   resolver's exact URL-and-state predicate.
 * - PR ambiguity failures (`More than one open PR has this head...`) clear ONLY
 *   when a fresh live query of `commits/<sha>/pulls` confirms exactly one
 *   eligible open internal PR matches this SHA and PR number.
 * - Untagged preview mismatches and invalid-URL failures stay unresolved.
 *
 * @param {GitHubCommitStatusRecord[]} statuses
 * @param {DeploymentState} deployment
 * @param {() => boolean} [hasSingleEligiblePr]
 */
const findUnresolvedExactPreviewFailure = (
  statuses,
  deployment,
  hasSingleEligiblePr = () => false
) => {
  const relevant = (Array.isArray(statuses) ? statuses : []).filter(
    (status) =>
      status &&
      status.context === "Workspace E2E" &&
      status.creator?.login === "github-actions[bot]"
  );

  for (const status of relevant) {
    if (status.state !== "failure" && status.state !== "error") {
      continue;
    }

    const desc = String(status.description ?? "");
    const [, expectedOutcome, expectedTag] =
      PREVIEW_MISMATCH_TAG_PATTERN.exec(desc) ?? [];
    if (expectedOutcome !== undefined && expectedTag !== undefined) {
      if (!deployment.matchesExactPreview(expectedOutcome, expectedTag)) {
        return { description: desc, expectedOutcome, expectedTag };
      }
      continue;
    }

    if (desc.startsWith("More than one open PR has this head")) {
      if (!hasSingleEligiblePr()) {
        return { description: desc };
      }
      continue;
    }

    if (
      desc.startsWith("No Vercel deployment record matches this preview yet") ||
      desc.startsWith("The event named no immutable Vercel preview URL")
    ) {
      return { description: desc };
    }
  }

  return null;
};

/**
 * Resolves the current (newest) Vercel deployment's current (newest) status
 * for `sha`. Never falls through from an unresolved (`in_progress`, `queued`,
 * `pending`) current deployment or status to an older deployment or status.
 * Also provides `matchesExactPreview(expectedOutcome, expectedTag)` applying
 * the same URL-and-state predicate as `resolve-target` across this SHA's
 * Vercel deployments so sync can check whether a rejected preview record now
 * exists with the expected outcome.
 * @param {string} sha
 * @returns {DeploymentState}
 */
const fetchDeploymentState = (sha) => {
  const neverMatches = () => false;
  /** @type {GitHubRead<GitHubDeployment[]>} */
  const deploymentsRes = ghApiJson([
    "--method",
    "GET",
    `${repoApi}/deployments`,
    "-f",
    `sha=${sha}`,
    "-f",
    `environment=${PREVIEW_ENVIRONMENT}`,
    "-f",
    "per_page=100",
  ]);
  if (!deploymentsRes.ok || !Array.isArray(deploymentsRes.data)) {
    return {
      state: "unavailable",
      previewUrl: "",
      absent: false,
      matchesExactPreview: neverMatches,
    };
  }
  if (deploymentsRes.data.length === 0) {
    // A readable, well-formed, empty answer for this exact SHA and preview
    // environment. Callers that do not opt into on-demand previews keep
    // treating it as pending.
    return {
      state: "pending",
      previewUrl: "",
      absent: true,
      matchesExactPreview: neverMatches,
    };
  }
  const vercelDeployments = deploymentsRes.data.filter(
    (entry) => entry?.creator?.login === "vercel[bot]" && entry?.id != null
  );
  const [currentDeployment] = vercelDeployments;
  if (currentDeployment === undefined) {
    return {
      state: "pending",
      previewUrl: "",
      absent: false,
      matchesExactPreview: neverMatches,
    };
  }
  /** @type {GitHubRead<GitHubDeploymentStatus[]>} */
  const statusesRes = ghApiJson([
    `${repoApi}/deployments/${currentDeployment.id}/statuses`,
  ]);
  if (!statusesRes.ok || !Array.isArray(statusesRes.data)) {
    return {
      state: "unavailable",
      previewUrl: "",
      absent: false,
      matchesExactPreview: neverMatches,
    };
  }

  const statusesByDeploymentId = new Map([
    [currentDeployment.id, statusesRes.data],
  ]);
  /**
   * @param {string} expectedOutcome
   * @param {string} expectedTag
   */
  const matchesExactPreview = (expectedOutcome, expectedTag) => {
    for (const entry of vercelDeployments) {
      let entryStatuses = statusesByDeploymentId.get(entry.id);
      if (entryStatuses === undefined) {
        /** @type {GitHubRead<GitHubDeploymentStatus[]>} */
        const res = ghApiJson([`${repoApi}/deployments/${entry.id}/statuses`]);
        if (!res.ok || !Array.isArray(res.data)) {
          return false;
        }
        entryStatuses = res.data;
        statusesByDeploymentId.set(entry.id, entryStatuses);
      }
      const matched = entryStatuses.some((status) => {
        const envUrl = normalizePreviewUrl(status?.environment_url);
        return (
          envUrl !== "" &&
          deploymentStatusMatchesOutcome(status, expectedOutcome) &&
          previewUrlTag(envUrl) === expectedTag
        );
      });
      if (matched) {
        return true;
      }
    }
    return false;
  };

  if (statusesRes.data.length === 0) {
    return {
      state: "pending",
      previewUrl: "",
      absent: false,
      matchesExactPreview,
    };
  }
  const currentStatus = statusesRes.data[0];
  const envUrl = normalizePreviewUrl(currentStatus?.environment_url);
  if (currentStatus?.state === "success" && envUrl !== "") {
    return {
      state: "success",
      previewUrl: envUrl,
      absent: false,
      matchesExactPreview,
    };
  }
  if (
    currentStatus?.state === "inactive" &&
    currentStatus?.description === "Skipped - Not affected"
  ) {
    return {
      state: "skipped",
      previewUrl: "",
      absent: false,
      matchesExactPreview,
    };
  }
  if (currentStatus?.state === "failure" || currentStatus?.state === "error") {
    return {
      state: "failed",
      previewUrl: "",
      absent: false,
      matchesExactPreview,
    };
  }
  return {
    state: "pending",
    previewUrl: "",
    absent: false,
    matchesExactPreview,
  };
};

/**
 * @param {string} sha
 * @param {StatusPost & { readonly context: string }} status
 */
const postCommitStatus = (sha, { context, state, description, targetUrl }) => {
  /** @type {GitHubRead<{ readonly id?: number } | null>} */
  const res = ghApiJson([
    "--method",
    "POST",
    `${repoApi}/statuses/${sha}`,
    "-f",
    `state=${state}`,
    "-f",
    `context=${context}`,
    "-f",
    `description=${description}`,
    "-f",
    `target_url=${targetUrl}`,
  ]);
  if (!res.ok) {
    throw new Error(
      `Failed to publish ${context} status (${state}): ${res.error}`
    );
  }
  return res.data;
};

/** @param {readonly WorkflowE2EFlowId[]} flowIds */
const toCanonicalFlows = (flowIds) => {
  if (flowIds.length === 0) return "none";
  if (flowIds.length === WORKSPACE_E2E_FLOW_IDS.length) return "all";
  return flowIds.join(",");
};

/** @typedef {StatusPost & { readonly id: number | undefined }} TentativePost */

/**
 * Removes every tentative status posted by THIS process during the current CAS
 * loop so no retry can ever treat its own tentative write as proof of a pass.
 * @param {GitHubCommitStatusRecord[]} statuses
 * @param {readonly TentativePost[]} tentativePosts
 */
const stripTentativePosts = (statuses, tentativePosts) => {
  if (!Array.isArray(statuses) || statuses.length === 0) return [];
  if (tentativePosts.length === 0) return statuses;
  const remainingTentative = [...tentativePosts];
  const filtered = [];
  for (const status of statuses) {
    const matchIndex = remainingTentative.findIndex((post) => {
      if (post.id != null) {
        return status?.id === post.id;
      }
      return (
        status?.context === "Workspace E2E" &&
        status?.creator?.login === "github-actions[bot]" &&
        status?.state === post.state &&
        status?.description === post.description &&
        status?.target_url === post.targetUrl
      );
    });
    if (matchIndex !== -1) {
      remainingTentative.splice(matchIndex, 1);
      continue;
    }
    filtered.push(status);
  }
  return filtered;
};

/**
 * @param {CommitStatusFlowSummary} summary
 * @param {readonly WorkflowE2EFlowId[]} flowIds
 */
const findActiveRunForFlows = (summary, flowIds) => {
  if (!Array.isArray(summary.activeRuns) || summary.activeRuns.length === 0) {
    return null;
  }
  const wanted = new Set(flowIds);
  const matching = summary.activeRuns.find((run) =>
    run.flows.some((flow) => wanted.has(flow))
  );
  return matching ?? summary.activeRuns[0];
};

/**
 * @param {CommitStatusFlowSummary} summary
 * @param {readonly WorkflowE2EFlowId[]} selection
 * @param {string} ownerUrl
 */
const findForeignActiveRun = (summary, selection, ownerUrl) =>
  summary.activeRuns.find(
    (run) =>
      run.targetUrl !== "" &&
      run.targetUrl !== ownerUrl &&
      run.flows.some((flow) => selection.includes(flow))
  );

/**
 * @param {GitHubCommitStatusRecord[]} statuses
 * @param {string} sourceRun
 * @param {readonly WorkflowE2EFlowId[]} selection
 */
const readPilotStatusOrder = (statuses, sourceRun, selection) => {
  const relevant = statuses.filter(
    (status) =>
      status?.context === "Workspace E2E" &&
      status.creator?.login === "github-actions[bot]"
  );
  // GitHub lists the newest statuses first. The source pending write precedes
  // its test and gives us the boundary for later results on this same SHA.
  const source = relevant.findIndex(
    (status) => status.state === "pending" && status.target_url === sourceRun
  );
  const later =
    source < 0
      ? undefined
      : relevant.slice(0, source).find((status) => {
          if (status.target_url === sourceRun) return false;
          const verdict = classifyE2EStatusDescription(status.description);
          if (status.state === "success") {
            return (
              verdict.kind === "passed" &&
              selection.every((flow) => verdict.selected.includes(flow))
            );
          }
          const tested = "selected" in verdict ? verdict.selected : [];
          return (
            (status.state === "failure" || status.state === "error") &&
            (tested.length === 0 ||
              tested.some((flow) => selection.includes(flow)))
          );
        });
  return { sourceFound: source >= 0, later };
};

/**
 * Filters a carried flow set against head-SHA failures and active reruns so an
 * outgoing `same-tree-passed` status never advertises a flow that failed or is
 * actively running on the head SHA.
 * @param {readonly WorkflowE2EFlowId[]} carriedFlows
 * @param {CommitStatusFlowSummary} headSummary
 */
const filterSafeCarriedFlows = (carriedFlows, headSummary) => {
  const blocked = new Set([
    ...headSummary.failedFlows,
    ...headSummary.runningFlows,
  ]);
  return carriedFlows.filter((flow) => !blocked.has(flow));
};

/**
 * Evaluates a same-tree source commit's real runs against `requestedSelected`,
 * excluding any flow that failed or is actively running on the head SHA from
 * the advertised carried flow set.
 * @param {string} commitSha
 * @param {GitHubCommitStatusRecord[]} commitStatuses
 * @param {readonly WorkflowE2EFlowId[]} requestedSelected
 * @param {CommitStatusFlowSummary} headSummary
 */
const evaluateSameTreeCommit = (
  commitSha,
  commitStatuses,
  requestedSelected,
  headSummary
) => {
  const summary = summarizeCommitStatuses(commitStatuses, {
    includeCarried: false,
  });
  if (summary.latestRunKind === "" || summary.latestRunKind === "superseded") {
    return null;
  }
  const safeCarried = headSummary
    ? filterSafeCarriedFlows(summary.realPassedFlows, headSummary)
    : summary.realPassedFlows;
  const realMissing = diffFlowIds(requestedSelected, safeCarried);
  if (realMissing.length === 0) {
    return {
      state: "success",
      description: formatE2EStatusDescription({
        kind: "same-tree-passed",
        flows: toCanonicalFlows(safeCarried),
        sourceSha: commitSha,
      }),
    };
  }
  const failedSet = new Set(summary.failedFlows);
  if (requestedSelected.some((id) => failedSet.has(id))) {
    return {
      state: "failure",
      description: `Same tree as ${commitSha.slice(0, 7)}, which failed E2E`,
    };
  }
  const runningSet = new Set(summary.runningFlows);
  if (requestedSelected.some((id) => runningSet.has(id))) {
    return {
      state: "failure",
      description: `Same tree as ${commitSha.slice(0, 7)}, whose E2E is still running; rerun this check after it ends`,
    };
  }
  if (summary.latestRunKind === "failed") {
    return {
      state: "failure",
      description: `Same tree as ${commitSha.slice(0, 7)}, which failed E2E`,
    };
  }
  if (summary.latestRunKind === "running") {
    return {
      state: "failure",
      description: `Same tree as ${commitSha.slice(0, 7)}, whose E2E is still running; rerun this check after it ends`,
    };
  }
  return {
    state: "failure",
    description: `Same tree as ${commitSha.slice(0, 7)} lacks required E2E flows; deploy its Workspace preview`,
  };
};

/**
 * A concurrent success may stand only on a resolved preview, or, with
 * on-demand previews, on an affirmatively absent one.
 * @param {DeploymentState} deployment
 */
const allowsSettledSuccess = (deployment) =>
  deployment.state === "success" ||
  deployment.state === "skipped" ||
  (onDemandPreviews && deployment.absent === true);

/**
 * Executes a decide -> post -> post-write CAS verify loop so that:
 * - No writer can leave an unverified tentative `success` in place after a
 *   concurrent PR edit, validation failure, deployment change, real failure,
 *   or active rerun.
 * - Mutable metadata failures (`verifyAfterPost: true`) also verify after
 *   publication so a delayed failure cannot overwrite a concurrent correction.
 *
 * @template {StatusSnapshot & Partial<PilotProof>} Snapshot
 * @param {object} input
 * @param {string} input.sha
 * @param {string} input.prNumber
 * @param {() => Snapshot | Promise<Snapshot>} input.readSnapshot
 * @param {(snapshot: Snapshot & { readonly backendPreviewRequirement: BackendPreviewRequirement }) => StatusDecision} input.decide
 * @param {StatusDecision} [input.onBlockedSuccess]
 * @returns {Promise<StatusDecision>}
 */
const publishWithCasReconcile = async ({
  sha,
  prNumber,
  readSnapshot,
  decide,
  onBlockedSuccess,
}) => {
  /**
   * @param {Snapshot} snapshot
   * @returns {Promise<StatusDecision>}
   */
  const evaluate = async (snapshot) => {
    const backendPreviewRequirement = await readBackendPreviewRequirement(
      prNumber,
      sha
    );
    const current = { ...snapshot, backendPreviewRequirement };
    const decision = decide(current);
    if (
      backendPreviewRequirement === "not-required" ||
      (decision.state !== "success" && !decision.satisfiedSuccess)
    ) {
      return decision;
    }
    if (backendPreviewRequirement === "pilot-owned") return { skipPost: true };
    const hasLiveProof = Boolean(
      current.liveGeneration &&
        current.liveGeneration === decision.verifiedGeneration
    );
    const blocked = backendPreviewBlock(
      current,
      parsePrBodyE2EFlows(String(snapshot.pr?.body ?? "")),
      hasLiveProof
    );
    if (!blocked) return decision;
    return onBlockedSuccess ?? { state: "failure", description: blocked };
  };

  /** @type {TentativePost[]} */
  const tentativePosts = [];
  /** @type {Snapshot | null} */
  let pendingSnapshot = null;
  /** @type {StatusDecision | null} */
  let overrideDecision = null;

  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
    const rawBefore = pendingSnapshot ?? (await readSnapshot());
    pendingSnapshot = null;
    /** @type {Snapshot} */
    const before = {
      ...rawBefore,
      statuses: rawBefore.statusesOk
        ? stripTentativePosts(rawBefore.statuses, tentativePosts)
        : rawBefore.statuses,
    };
    /** @type {StatusDecision} */
    const decision = overrideDecision ?? (await evaluate(before));
    overrideDecision = null;
    if (decision.skipPost) {
      if (tentativePosts.length === 0) {
        return decision;
      }
      // We already posted a tentative status earlier in this loop and the fresh
      // state no longer authorizes it. Never leave a tentative success behind.
      if (decision.restorePendingDescription) {
        const pendingTargetUrl = decision.restorePendingTargetUrl || runUrl;
        postCommitStatus(sha, {
          context: "Workspace E2E",
          state: "pending",
          description: decision.restorePendingDescription,
          targetUrl: pendingTargetUrl,
        });
        return {
          state: "pending",
          description: decision.restorePendingDescription,
          targetUrl: pendingTargetUrl,
        };
      }
      if (decision.undoDecision) {
        postCommitStatus(sha, {
          context: "Workspace E2E",
          state: decision.undoDecision.state,
          description: decision.undoDecision.description,
          targetUrl: decision.undoDecision.targetUrl || runUrl,
        });
        return decision.undoDecision;
      }
      postCommitStatus(sha, {
        context: "Workspace E2E",
        state: "failure",
        description: RACE_FAILURE_DESCRIPTION,
        targetUrl: runUrl,
      });
      return { state: "failure", description: RACE_FAILURE_DESCRIPTION };
    }

    const postTargetUrl = decision.targetUrl || runUrl;
    const posted = postCommitStatus(sha, {
      context: "Workspace E2E",
      state: decision.state,
      description: decision.description,
      targetUrl: postTargetUrl,
    });

    const mustVerify =
      decision.state === "success" || decision.verifyAfterPost === true;
    if (!mustVerify) {
      return decision;
    }

    tentativePosts.push({
      id: posted && typeof posted === "object" ? posted.id : undefined,
      state: decision.state,
      description: decision.description,
      targetUrl: postTargetUrl,
    });

    // Verify linearizability against fresh live state after writing, excluding
    // all tentative posts made by this process.
    const rawAfter = await readSnapshot();
    const after = {
      ...rawAfter,
      statuses: rawAfter.statusesOk
        ? stripTentativePosts(rawAfter.statuses, tentativePosts)
        : rawAfter.statuses,
    };
    const verifyDecision = await evaluate(after);

    const samePr =
      before.prOk &&
      after.prOk &&
      before.pr?.head?.sha === after.pr?.head?.sha &&
      (before.pr?.body ?? "") === (after.pr?.body ?? "");
    const sameDeployment =
      before.deployment.state === after.deployment.state &&
      before.deployment.previewUrl === after.deployment.previewUrl &&
      (!onDemandPreviews ||
        before.deployment.absent === after.deployment.absent);

    if (
      samePr &&
      sameDeployment &&
      !verifyDecision.skipPost &&
      verifyDecision.state === decision.state &&
      verifyDecision.description === decision.description &&
      (verifyDecision.targetUrl || runUrl) === postTargetUrl
    ) {
      return decision;
    }

    // If a concurrent active rerun appeared right beneath our tentative write,
    // restore the pending running status preserving the active run's original
    // target_url so that run still recognizes ownership when it ends.
    if (verifyDecision.restorePendingDescription) {
      const pendingTargetUrl = verifyDecision.restorePendingTargetUrl || runUrl;
      postCommitStatus(sha, {
        context: "Workspace E2E",
        state: "pending",
        description: verifyDecision.restorePendingDescription,
        targetUrl: pendingTargetUrl,
      });
      return {
        state: "pending",
        description: verifyDecision.restorePendingDescription,
        targetUrl: pendingTargetUrl,
      };
    }

    // If verification produced a non-success decision that does not itself
    // require post-write verification (for example a concurrent real failure,
    // PR invalidation, or widened flows requiring dispatch), apply it now and
    // preserve its dispatchAction.
    if (
      !verifyDecision.skipPost &&
      verifyDecision.state !== "success" &&
      verifyDecision.verifyAfterPost !== true
    ) {
      const finalTargetUrl = verifyDecision.targetUrl || runUrl;
      postCommitStatus(sha, {
        context: "Workspace E2E",
        state: verifyDecision.state,
        description: verifyDecision.description,
        targetUrl: finalTargetUrl,
      });
      return verifyDecision;
    }

    // If verification returned skipPost after we already wrote a tentative
    // status, accept it ONLY when verification affirmatively proved the live
    // selection is already satisfied (`satisfiedSuccess: true`, e.g. a genuine
    // concurrent pass landed). When a tentative failure overwrote a concurrent
    // success, reinstate that success and CAS-verify it on the next attempt.
    if (verifyDecision.skipPost) {
      const sameSuccessOwner =
        decision.state === "success" &&
        (!verifyDecision.reinstateDecision?.targetUrl ||
          verifyDecision.reinstateDecision.targetUrl === postTargetUrl);
      if (
        sameSuccessOwner &&
        verifyDecision.satisfiedSuccess === true &&
        after.prOk &&
        allowsSettledSuccess(after.deployment)
      ) {
        return decision;
      }
      if (
        !sameSuccessOwner &&
        verifyDecision.satisfiedSuccess === true &&
        verifyDecision.reinstateDecision &&
        after.prOk &&
        allowsSettledSuccess(after.deployment)
      ) {
        pendingSnapshot = rawAfter;
        overrideDecision = verifyDecision.reinstateDecision;
        continue;
      }
      if (verifyDecision.undoDecision) {
        if (
          verifyDecision.undoDecision.state === decision.state &&
          verifyDecision.undoDecision.description === decision.description &&
          (verifyDecision.undoDecision.targetUrl || runUrl) === postTargetUrl
        ) {
          return decision;
        }
        postCommitStatus(sha, {
          context: "Workspace E2E",
          state: verifyDecision.undoDecision.state,
          description: verifyDecision.undoDecision.description,
          targetUrl: verifyDecision.undoDecision.targetUrl || runUrl,
        });
        return verifyDecision.undoDecision;
      }
      if (decision.state !== "success") {
        return decision;
      }
      postCommitStatus(sha, {
        context: "Workspace E2E",
        state: "failure",
        description: RACE_FAILURE_DESCRIPTION,
        targetUrl: runUrl,
      });
      return { state: "failure", description: RACE_FAILURE_DESCRIPTION };
    }

    // Verification produced a new decision (e.g. a different `success` after
    // a concurrent fix to `none`, or a mutable failure): reuse `rawAfter` on
    // the next attempt (with `tentativePosts` stripped at the top).
    pendingSnapshot = rawAfter;
  }

  postCommitStatus(sha, {
    context: "Workspace E2E",
    state: "failure",
    description: RACE_FAILURE_DESCRIPTION,
    targetUrl: runUrl,
  });
  return { state: "failure", description: RACE_FAILURE_DESCRIPTION };
};

const runPublishCompletedPilot = async () => {
  const { findPilotRunGeneration, pilotRunUrl, pilotTargetKey } = await import(
    "../workspace-backend-preview/run-proof.mjs"
  );
  const { readCompletedPreviewGeneration } = await import(
    "../workspace-backend-preview/e2e-gate.mjs"
  );
  if (!/^[1-9][0-9]{0,8}$/.test(pilotPrNumber)) return;

  const initial = fetchPr(pilotPrNumber);
  if (!initial.ok || !isEligibleInternalPr(initial.data)) return;
  const sha = initial.data.head.sha;
  if (!sha || !/^[0-9a-f]{40}$/.test(sha)) return;
  const source = pilotRunUrl(
    process.env.PILOT_SOURCE_RUN_ID,
    process.env.PILOT_SOURCE_RUN_ATTEMPT
  );
  const [sourceRun = source] = source.split("/attempts/");

  /** @returns {Promise<StatusSnapshot & PilotProof>} */
  const readSnapshot = async () => {
    const prRead = fetchPr(pilotPrNumber);
    const pr = prRead.data;
    const deployment = fetchDeploymentState(sha);
    const statusesRead = fetchCommitStatuses(sha);
    const selection = parsePrBodyE2EFlows(String(pr?.body ?? ""));
    const statusesOk = statusesRead.ok && Array.isArray(statusesRead.data);
    const snapshot = {
      prOk: prRead.ok,
      pr,
      deployment,
      statusesOk,
      statuses: statusesOk ? statusesRead.data : [],
      selection,
    };
    if (
      !prRead.ok ||
      !isEligibleInternalPr(pr) ||
      pr.head.sha !== sha ||
      deployment.state !== "success" ||
      !selection.ok ||
      !selection.selected.includes(BACKEND_PREVIEW_FLOW)
    )
      return snapshot;

    const target = pilotTargetKey(
      pilotPrNumber,
      sha,
      previewUrlDigest(deployment.previewUrl),
      selection.flows
    );
    const generation = findPilotRunGeneration({
      targetUrl: source,
      target,
      read: readPilotRun,
    });
    if (!generation) return snapshot;

    let liveGeneration;
    try {
      liveGeneration = await readCompletedPreviewGeneration(
        {
          number: Number(pilotPrNumber),
          sha,
          expectedOrigin: deployment.previewUrl,
        },
        { ...process.env, GIT_REF: pr.head.ref }
      );
    } catch {
      // A changed or unavailable protected deployment cannot authorize a pass.
    }
    return { ...snapshot, target, generation, liveGeneration };
  };

  const confirmed = await readSnapshot();
  if (!confirmed.generation) return;

  const result = await publishWithCasReconcile({
    sha,
    prNumber: pilotPrNumber,
    readSnapshot,
    decide: /** @returns {StatusDecision} */ ({
      backendPreviewRequirement,
      prOk,
      pr,
      selection,
      liveGeneration,
      target,
      generation,
      statusesOk,
      statuses,
    }) => {
      if (
        backendPreviewRequirement !== "required" ||
        !prOk ||
        !selection.ok ||
        !isEligibleInternalPr(pr) ||
        pr.head.sha !== sha ||
        generation !== confirmed.generation
      ) {
        return { skipPost: true };
      }
      if (!statusesOk) {
        return {
          state: "failure",
          description: STATUSES_UNAVAILABLE_DESCRIPTION,
          targetUrl: sourceRun,
          verifyAfterPost: true,
        };
      }
      const pending = findForeignActiveRun(
        summarizeCommitStatuses(statuses),
        selection.selected,
        sourceRun
      );
      if (pending) {
        return {
          skipPost: true,
          restorePendingDescription: pending.description,
          restorePendingTargetUrl: pending.targetUrl,
        };
      }
      const { sourceFound, later } = readPilotStatusOrder(
        statuses,
        sourceRun,
        selection.selected
      );
      if (!sourceFound) return { skipPost: true };
      const failedProof = {
        state: "failure",
        description: BACKEND_PREVIEW_PROOF_REQUIRED,
        targetUrl: sourceRun,
        verifyAfterPost: true,
      };
      if (later?.state === "success") {
        const laterGeneration = findPilotRunGeneration({
          targetUrl: later.target_url,
          target,
          read: readPilotRun,
          followLatest: true,
        });
        if (laterGeneration && laterGeneration === liveGeneration) {
          return {
            skipPost: true,
            satisfiedSuccess: true,
            verifiedGeneration: laterGeneration,
            reinstateDecision: {
              state: "success",
              description: later.description ?? "",
              targetUrl: later.target_url,
            },
          };
        }
        return failedProof;
      }
      if (later) {
        return {
          skipPost: true,
          undoDecision: {
            state: later.state ?? "failure",
            description: later.description || BACKEND_PREVIEW_PROOF_REQUIRED,
            targetUrl: later.target_url || sourceRun,
          },
        };
      }
      return liveGeneration === generation
        ? {
            state: "success",
            description: formatE2EStatusDescription({
              kind: "passed",
              flows: selection.flows,
            }),
            targetUrl: sourceRun,
            verifiedGeneration: generation,
          }
        : failedProof;
    },
  });
  if (
    (result.state === "success" || result.state === "failure") &&
    (!result.targetUrl || result.targetUrl === sourceRun)
  ) {
    postCommitStatus(sha, {
      context: BACKEND_PREVIEW_CONTEXT,
      state: result.state,
      description:
        result.state === "success"
          ? backendProofDescription(confirmed.generation)
          : BACKEND_PREVIEW_PROOF_REQUIRED,
      targetUrl: source,
    });
  }
};

const runPublishFinalStatus = async () => {
  const targetSha = process.env.TARGET_SHA ?? "";
  const prNumber = process.env.PR_NUMBER ?? "";
  const statusState = process.env.STATUS_STATE ?? "failure";
  const allocationDescription = process.env.ALLOCATION_DESCRIPTION ?? "";
  const supersededDescription =
    process.env.SUPERSEDED_DESCRIPTION || WORKSPACE_E2E_SUPERSEDED_DESCRIPTION;
  const effectiveFlows = (process.env.FLOWS ?? "").trim() || "all";

  const parsedRunFlows = parseFlowsInput(effectiveFlows);
  if (!parsedRunFlows.ok) {
    throw new Error(parsedRunFlows.error);
  }

  if (
    statusState === "success" &&
    process.env.BACKEND_PREVIEW_REQUIRED === "true"
  ) {
    postCommitStatus(targetSha, {
      context: "Workspace E2E allocation",
      state: "success",
      description: allocationDescription,
      targetUrl: runUrl,
    });
    return;
  }

  const readSnapshot = () => {
    /** @type {GitHubRead<GitHubPullRequest | null>} */
    const prRes = prNumber
      ? fetchPr(prNumber)
      : { ok: false, error: "No PR number" };
    const statusesRes = fetchCommitStatuses(targetSha);
    const deployment = fetchDeploymentState(targetSha);
    return {
      prOk: prRes.ok && Boolean(prRes.data),
      pr: prRes.ok ? prRes.data : null,
      statusesOk: statusesRes.ok && Array.isArray(statusesRes.data),
      statuses:
        statusesRes.ok && Array.isArray(statusesRes.data)
          ? statusesRes.data
          : [],
      deployment,
      hasSingleEligiblePr: createSingleEligiblePrChecker(targetSha, prNumber),
    };
  };

  if (statusState === "success") {
    await publishWithCasReconcile({
      sha: targetSha,
      prNumber,
      readSnapshot,
      decide: /** @returns {StatusDecision} */ ({
        prOk,
        pr,
        statusesOk,
        statuses,
        deployment,
        hasSingleEligiblePr,
      }) => {
        if (!prOk) {
          return { state: "failure", description: PR_UNAVAILABLE_DESCRIPTION };
        }
        if (deployment.state === "failed") {
          return {
            state: "failure",
            description: DEPLOYMENT_FAILED_DESCRIPTION,
          };
        }
        if (deployment.state !== "success") {
          return {
            state: "failure",
            description: DEPLOYMENT_UNAVAILABLE_DESCRIPTION,
          };
        }
        if (!statusesOk) {
          return {
            state: "failure",
            description: STATUSES_UNAVAILABLE_DESCRIPTION,
          };
        }

        const headSha = String(pr?.head?.sha ?? "");
        const prBody = String(pr?.body ?? "");

        const summary = summarizeCommitStatuses(statuses, {
          includeCarried: false,
        });
        const union =
          effectiveFlows === "all"
            ? [...WORKSPACE_E2E_FLOW_IDS]
            : unionFlowIds(summary.realPassedFlows, parsedRunFlows.selected);
        const unionCsv = toCanonicalFlows(union);

        if (/^[0-9a-f]{40}$/.test(headSha) && headSha !== targetSha) {
          // The head moved after this run passed; preserve this SHA's real pass
          // without evaluating the newer head's PR body against it.
          return {
            state: "success",
            description: formatE2EStatusDescription({
              kind: "passed",
              flows: unionCsv,
            }),
          };
        }

        const parsedPr = parsePrBodyE2EFlows(prBody);
        if (!parsedPr.ok) {
          return { state: "failure", description: INVALID_FLOWS_DESCRIPTION };
        }

        const unresolvedExactPreview = findUnresolvedExactPreviewFailure(
          statuses,
          deployment,
          hasSingleEligiblePr
        );
        if (unresolvedExactPreview) {
          return {
            state: "failure",
            description: unresolvedExactPreview.description,
            verifyAfterPost: true,
          };
        }

        // Never overwrite a newer active run started by a DIFFERENT workflow run
        // for any requested flow.
        const foreignActiveRun = findForeignActiveRun(
          summary,
          parsedPr.selected,
          runUrl
        );
        if (foreignActiveRun) {
          return {
            skipPost: true,
            restorePendingDescription: foreignActiveRun.description,
            restorePendingTargetUrl: foreignActiveRun.targetUrl,
          };
        }

        const missingFromUnion = diffFlowIds(parsedPr.selected, union);
        if (missingFromUnion.length === 0) {
          return {
            state: "success",
            description: formatE2EStatusDescription({
              kind: "passed",
              flows: unionCsv,
            }),
          };
        }

        return {
          state: "failure",
          description: formatE2EStatusDescription({
            kind: "partial",
            flows: unionCsv,
          }),
        };
      },
    });

    postCommitStatus(targetSha, {
      context: "Workspace E2E allocation",
      state: statusState,
      description: allocationDescription,
      targetUrl: runUrl,
    });
    return;
  }

  // Failure path: check if superseded first; otherwise ALWAYS record the actual
  // run failure in commit status history, then ALWAYS reconcile against the
  // live PR selection (even if the initial PR body was invalid and was fixed to
  // `none` before reconciliation).
  /** @type {GitHubRead<GitHubPullRequest | null>} */
  const initialPr = prNumber
    ? fetchPr(prNumber)
    : { ok: false, error: "No PR number" };
  const initialHeadSha = initialPr.ok
    ? String(initialPr.data?.head?.sha ?? "")
    : "";
  if (/^[0-9a-f]{40}$/.test(initialHeadSha) && initialHeadSha !== targetSha) {
    postCommitStatus(targetSha, {
      context: "Workspace E2E",
      state: "failure",
      description: supersededDescription,
      targetUrl: runUrl,
    });
    postCommitStatus(targetSha, {
      context: "Workspace E2E allocation",
      state: "failure",
      description: supersededDescription,
      targetUrl: runUrl,
    });
    return;
  }

  const failedDescription = formatE2EStatusDescription({
    kind: "failed",
    flows: effectiveFlows,
  });
  postCommitStatus(targetSha, {
    context: "Workspace E2E",
    state: "failure",
    description: failedDescription,
    targetUrl: runUrl,
  });

  if (prNumber) {
    const undoToFailure = {
      state: "failure",
      description: failedDescription,
      targetUrl: runUrl,
    };
    await publishWithCasReconcile({
      sha: targetSha,
      prNumber,
      readSnapshot,
      onBlockedSuccess: { skipPost: true, undoDecision: undoToFailure },
      decide: /** @returns {StatusDecision} */ ({
        prOk,
        pr,
        statusesOk,
        statuses,
        deployment,
        hasSingleEligiblePr,
      }) => {
        if (!prOk) {
          return { skipPost: true, undoDecision: undoToFailure };
        }
        const headSha = String(pr?.head?.sha ?? "");
        if (/^[0-9a-f]{40}$/.test(headSha) && headSha !== targetSha) {
          return { skipPost: true, undoDecision: undoToFailure };
        }
        const parsedPr = parsePrBodyE2EFlows(String(pr?.body ?? ""));
        if (!parsedPr.ok) {
          return {
            skipPost: true,
            undoDecision: {
              state: "failure",
              description: INVALID_FLOWS_DESCRIPTION,
              targetUrl: runUrl,
            },
          };
        }
        if (parsedPr.flows === "none") {
          if (
            (deployment.state === "success" ||
              deployment.state === "skipped") &&
            statusesOk &&
            !findUnresolvedExactPreviewFailure(
              statuses,
              deployment,
              hasSingleEligiblePr
            )
          ) {
            return {
              state: "success",
              description: formatE2EStatusDescription({
                kind: "skipped-none",
              }),
            };
          }
          return { skipPost: true, undoDecision: undoToFailure };
        }
        if (deployment.state === "success" && statusesOk) {
          // Ensure the failure we just posted is reflected even under
          // read-after-write lag, while preserving server order if already
          // present (so a newer foreign active run above it is still recognized).
          const alreadyRecorded = statuses.some(
            (status) =>
              status?.context === "Workspace E2E" &&
              status?.creator?.login === "github-actions[bot]" &&
              status?.state === "failure" &&
              status?.description === failedDescription &&
              (status?.target_url == null || status?.target_url === runUrl)
          );
          /** @type {GitHubCommitStatusRecord[]} */
          const effectiveStatuses = alreadyRecorded
            ? statuses
            : [
                {
                  context: "Workspace E2E",
                  creator: { login: "github-actions[bot]" },
                  description: failedDescription,
                  state: "failure",
                  target_url: runUrl,
                },
                ...statuses,
              ];
          if (
            findUnresolvedExactPreviewFailure(
              effectiveStatuses,
              deployment,
              hasSingleEligiblePr
            )
          ) {
            return { skipPost: true, undoDecision: undoToFailure };
          }
          const summary = summarizeCommitStatuses(effectiveStatuses, {
            includeCarried: false,
          });
          const foreignActiveRun = summary.activeRuns.find(
            (run) =>
              run.targetUrl !== "" &&
              run.targetUrl !== runUrl &&
              run.flows.some((flow) => parsedPr.selected.includes(flow))
          );
          if (foreignActiveRun) {
            return {
              state: "pending",
              description: foreignActiveRun.description,
              targetUrl: foreignActiveRun.targetUrl,
            };
          }
          const missingReal = diffFlowIds(
            parsedPr.selected,
            summary.realPassedFlows
          );
          if (missingReal.length === 0) {
            return {
              state: "success",
              description: formatE2EStatusDescription({
                kind: "restored",
                flows: summary.realPassedFlowsCsv,
              }),
            };
          }
        }
        return { skipPost: true, undoDecision: undoToFailure };
      },
    });
  }

  postCommitStatus(targetSha, {
    context: "Workspace E2E allocation",
    state: statusState,
    description: allocationDescription,
    targetUrl: runUrl,
  });
};

const runPublishStatusWithoutRun = async () => {
  const targetSha = process.env.TARGET_SHA ?? "";
  const prNumber = process.env.PR_NUMBER ?? "";
  const statusState = process.env.STATUS_STATE ?? "failure";
  const statusDescription = process.env.STATUS_DESCRIPTION ?? "";
  const statusReason = (process.env.STATUS_REASON ?? "").trim();

  if (!prNumber) {
    postCommitStatus(targetSha, {
      context: "Workspace E2E",
      state: statusState === "success" ? "failure" : statusState,
      description:
        statusState === "success"
          ? PR_UNAVAILABLE_DESCRIPTION
          : statusDescription,
      targetUrl: runUrl,
    });
    return;
  }

  const readSnapshot = () => {
    const prRes = fetchPr(prNumber);
    const deployment = fetchDeploymentState(targetSha);
    const statusesRes = fetchCommitStatuses(targetSha);
    return {
      prOk: prRes.ok && Boolean(prRes.data),
      pr: prRes.ok ? prRes.data : null,
      statusesOk: statusesRes.ok && Array.isArray(statusesRes.data),
      statuses:
        statusesRes.ok && Array.isArray(statusesRes.data)
          ? statusesRes.data
          : [],
      deployment,
      hasSingleEligiblePr: createSingleEligiblePrChecker(targetSha, prNumber),
    };
  };

  // Delayed failure path: ONLY reconcile failures whose recorded reason is
  // explicitly a mutable metadata or deployment-state reason. Exact-preview
  // resolution failures (such as `preview-record-mismatch` or `invalid-url`)
  // are never cleared by an unrelated deployment on the same SHA.
  if (statusState !== "success") {
    if (!RECONCILABLE_NO_RUN_REASONS.has(statusReason)) {
      postCommitStatus(targetSha, {
        context: "Workspace E2E",
        state: statusState,
        description: statusDescription,
        targetUrl: runUrl,
      });
      return;
    }

    const defaultFailure = {
      state: statusState,
      description: statusDescription,
      verifyAfterPost: true,
    };
    await publishWithCasReconcile({
      sha: targetSha,
      prNumber,
      readSnapshot,
      onBlockedSuccess: defaultFailure,
      decide: /** @returns {StatusDecision} */ ({
        prOk,
        pr,
        statusesOk,
        statuses,
        deployment,
        hasSingleEligiblePr,
      }) => {
        if (!prOk) {
          return defaultFailure;
        }
        const headSha = String(pr?.head?.sha ?? "");
        if (/^[0-9a-f]{40}$/.test(headSha) && headSha !== targetSha) {
          return { state: statusState, description: statusDescription };
        }
        if (deployment.state === "failed") {
          return {
            state: "failure",
            description: DEPLOYMENT_FAILED_DESCRIPTION,
            verifyAfterPost: true,
          };
        }
        if (deployment.state !== "success" && deployment.state !== "skipped") {
          return defaultFailure;
        }
        const parsedPr = parsePrBodyE2EFlows(String(pr?.body ?? ""));
        if (!parsedPr.ok) {
          return defaultFailure;
        }
        if (statusReason === "manual-none-conflict") {
          // A conflicting manual `flows=none` dispatch only resolves if the
          // live PR selection itself changed to `none`; keep the failure while
          // the PR still requests E2E flows.
          if (
            parsedPr.flows === "none" &&
            statusesOk &&
            !findUnresolvedExactPreviewFailure(
              statuses,
              deployment,
              hasSingleEligiblePr
            )
          ) {
            return {
              state: "success",
              description: formatE2EStatusDescription({ kind: "skipped-none" }),
            };
          }
          return defaultFailure;
        }
        if (!statusesOk) {
          return defaultFailure;
        }
        const unresolvedExactPreview = findUnresolvedExactPreviewFailure(
          statuses,
          deployment,
          hasSingleEligiblePr
        );
        if (unresolvedExactPreview) {
          return {
            state: "failure",
            description: unresolvedExactPreview.description,
            verifyAfterPost: true,
          };
        }
        if (parsedPr.flows === "none") {
          return {
            state: "success",
            description: formatE2EStatusDescription({ kind: "skipped-none" }),
          };
        }
        const summary = summarizeCommitStatuses(statuses, {
          includeCarried: true,
        });
        if (
          diffFlowIds(parsedPr.selected, summary.realPassedFlows).length === 0
        ) {
          return {
            state: "success",
            description: formatE2EStatusDescription({
              kind: "restored",
              flows: summary.realPassedFlowsCsv,
            }),
          };
        }
        const coveringCarried = findCoveringCarriedSource(
          summary.carriedSources,
          parsedPr.selected
        );
        if (coveringCarried) {
          return {
            state: "success",
            description: formatE2EStatusDescription({
              kind: "same-tree-passed",
              flows: coveringCarried.flowsCsv,
              sourceSha: coveringCarried.sourceSha,
            }),
          };
        }
        const inFlightCovered = unionFlowIds(
          summary.realPassedFlows,
          summary.runningFlows
        );
        if (
          summary.runningFlows.length > 0 &&
          diffFlowIds(parsedPr.selected, inFlightCovered).length === 0
        ) {
          const activeRun = findActiveRunForFlows(
            summary,
            diffFlowIds(parsedPr.selected, summary.realPassedFlows)
          );
          return {
            skipPost: true,
            restorePendingDescription: activeRun?.description,
            restorePendingTargetUrl: activeRun?.targetUrl,
          };
        }
        return defaultFailure;
      },
    });
    return;
  }

  const classified = classifyE2EStatusDescription(statusDescription);

  await publishWithCasReconcile({
    sha: targetSha,
    prNumber,
    readSnapshot,
    decide: /** @returns {StatusDecision} */ ({
      prOk,
      pr,
      statusesOk,
      statuses,
      deployment,
      hasSingleEligiblePr,
    }) => {
      if (!prOk) {
        return { state: "failure", description: PR_UNAVAILABLE_DESCRIPTION };
      }
      if (deployment.state === "failed") {
        return {
          state: "failure",
          description: DEPLOYMENT_FAILED_DESCRIPTION,
        };
      }
      if (deployment.state !== "success" && deployment.state !== "skipped") {
        return {
          state: "failure",
          description: DEPLOYMENT_UNAVAILABLE_DESCRIPTION,
        };
      }

      const headSha = String(pr?.head?.sha ?? "");
      if (/^[0-9a-f]{40}$/.test(headSha) && headSha !== targetSha) {
        if (classified.kind === "carried-passed") {
          if (!statusesOk) {
            return {
              state: "failure",
              description: STATUSES_UNAVAILABLE_DESCRIPTION,
            };
          }
          const summary = summarizeCommitStatuses(statuses, {
            includeCarried: false,
          });
          const safeCarried = filterSafeCarriedFlows(
            classified.selected,
            summary
          );
          if (safeCarried.length === 0) {
            if (summary.runningFlows.length > 0) {
              const activeRun = findActiveRunForFlows(
                summary,
                classified.selected
              );
              return {
                skipPost: true,
                restorePendingDescription: activeRun?.description,
                restorePendingTargetUrl: activeRun?.targetUrl,
              };
            }
            return {
              state: "failure",
              description: "Protected preview E2E failed on this commit",
            };
          }
          return {
            state: "success",
            description: formatE2EStatusDescription({
              kind: "same-tree-passed",
              flows: toCanonicalFlows(safeCarried),
              sourceSha: classified.sourceSha,
            }),
          };
        }
        return { state: "success", description: statusDescription };
      }

      const parsedPr = parsePrBodyE2EFlows(String(pr?.body ?? ""));
      if (!parsedPr.ok) {
        return { state: "failure", description: INVALID_FLOWS_DESCRIPTION };
      }

      if (!statusesOk) {
        return {
          state: "failure",
          description: STATUSES_UNAVAILABLE_DESCRIPTION,
        };
      }

      const unresolvedExactPreview = findUnresolvedExactPreviewFailure(
        statuses,
        deployment,
        hasSingleEligiblePr
      );
      if (unresolvedExactPreview) {
        const currentSummary = summarizeCommitStatuses(statuses, {
          includeCarried: false,
        });
        if (
          currentSummary.latestState === "failure" &&
          currentSummary.latestDescription ===
            unresolvedExactPreview.description
        ) {
          return {
            skipPost: true,
            undoDecision: {
              state: "failure",
              description: unresolvedExactPreview.description,
            },
          };
        }
        return {
          state: "failure",
          description: unresolvedExactPreview.description,
          verifyAfterPost: true,
        };
      }

      if (classified.kind === "skipped-none") {
        if (parsedPr.flows !== "none") {
          return {
            state: "failure",
            description:
              "PR E2E flows changed; run Workspace E2E for the newly requested flows",
          };
        }
        return { state: "success", description: statusDescription };
      }

      if (classified.kind === "carried-passed") {
        const summary = summarizeCommitStatuses(statuses, {
          includeCarried: false,
        });
        const runningSet = new Set(summary.runningFlows);
        if (parsedPr.selected.some((id) => runningSet.has(id))) {
          const activeRun = findActiveRunForFlows(summary, parsedPr.selected);
          return {
            skipPost: true,
            restorePendingDescription: activeRun?.description,
            restorePendingTargetUrl: activeRun?.targetUrl,
          };
        }
        const failedSet = new Set(summary.failedFlows);
        if (parsedPr.selected.some((id) => failedSet.has(id))) {
          return {
            state: "failure",
            description: "Protected preview E2E failed on this commit",
          };
        }
        // Exclude every head-failed or in-flight flow from the advertised
        // carried set so this status can never cover a flow that failed on head.
        const safeCarried = filterSafeCarriedFlows(
          classified.selected,
          summary
        );
        const missing = diffFlowIds(parsedPr.selected, safeCarried);
        if (missing.length > 0) {
          return {
            state: "failure",
            description:
              "PR E2E flows changed; same-tree commit lacks newly requested E2E flows",
          };
        }
        return {
          state: "success",
          description: formatE2EStatusDescription({
            kind: "same-tree-passed",
            flows: toCanonicalFlows(safeCarried),
            sourceSha: classified.sourceSha,
          }),
        };
      }

      return {
        state: "failure",
        description:
          "Workspace E2E status could not be verified; re-run the failed jobs",
      };
    },
  });
};

const runSyncPrFlows = async () => {
  const prNumber = process.env.PR_NUMBER ?? "";
  const eventAction = process.env.EVENT_ACTION ?? "";
  const eventLabel = (process.env.EVENT_LABEL ?? "").toLowerCase();
  const previewEvent =
    eventAction === "synchronize" ||
    eventAction === "labeled" ||
    eventAction === "unlabeled";
  const otherLabelEvent =
    (eventAction === "labeled" || eventAction === "unlabeled") &&
    eventLabel !== PREVIEW_REQUEST_LABEL;
  if ((previewEvent && !onDemandPreviews) || otherLabelEvent) {
    process.stdout.write(
      `Workspace E2E sync ignores this ${eventAction} event\n`
    );
    return;
  }
  const initialPrRes = fetchPr(prNumber);
  if (!initialPrRes.ok || !initialPrRes.data) {
    throw new Error(`Could not read PR #${prNumber}`);
  }
  const initialPr = initialPrRes.data;
  if (!isEligibleInternalPr(initialPr)) {
    process.stdout.write(
      `PR #${prNumber} is no longer an eligible open internal PR\n`
    );
    return;
  }

  const headSha = String(initialPr.head?.sha ?? "");
  const headRef = String(initialPr.head?.ref ?? "");
  if (!/^[0-9a-f]{40}$/.test(headSha)) {
    process.stderr.write(`PR #${prNumber} head SHA is invalid\n`);
    process.exit(1);
  }
  try {
    execFileSync("git", ["check-ref-format", "--branch", headRef], {
      stdio: "ignore",
    });
  } catch {
    process.stderr.write(`PR #${prNumber} head ref is invalid\n`);
    process.exit(1);
  }

  const initialParsed = parsePrBodyE2EFlows(String(initialPr.body ?? ""));
  if (!initialParsed.ok) {
    process.stderr.write(`${initialParsed.error}\n`);
    appendSummary(
      `Workspace E2E flow check failed for PR #${prNumber}: ${initialParsed.error}`
    );
    postCommitStatus(headSha, {
      context: "Workspace E2E",
      state: "failure",
      description: INVALID_FLOWS_DESCRIPTION,
      targetUrl: runUrl,
    });
    process.exit(1);
  }
  appendSummary(
    `PR #${prNumber} requests Workspace E2E flows: \`${initialParsed.flows}\``
  );

  const readSnapshot = () => {
    const prRes = fetchPr(prNumber);
    const statusesRes = fetchCommitStatuses(headSha);
    const deployment = fetchDeploymentState(headSha);
    return {
      prOk: prRes.ok && Boolean(prRes.data),
      pr: prRes.ok ? prRes.data : null,
      statusesOk: statusesRes.ok && Array.isArray(statusesRes.data),
      statuses:
        statusesRes.ok && Array.isArray(statusesRes.data)
          ? statusesRes.data
          : [],
      deployment,
      hasSingleEligiblePr: createSingleEligiblePrChecker(headSha, prNumber),
    };
  };

  const outcome = await publishWithCasReconcile({
    sha: headSha,
    prNumber,
    readSnapshot,
    decide: /** @returns {StatusDecision} */ ({
      backendPreviewRequirement,
      prOk,
      pr,
      statusesOk,
      statuses,
      deployment,
      hasSingleEligiblePr,
    }) => {
      if (!prOk) {
        return { state: "failure", description: PR_UNAVAILABLE_DESCRIPTION };
      }
      if (
        !isEligibleInternalPr(pr) ||
        String(pr?.head?.sha ?? "") !== headSha
      ) {
        return { skipPost: true };
      }
      const parsedPr = parsePrBodyE2EFlows(String(pr?.body ?? ""));
      if (!parsedPr.ok) {
        return {
          state: "failure",
          description: INVALID_FLOWS_DESCRIPTION,
          invalidPrError: parsedPr.error,
        };
      }
      if (!statusesOk) {
        return {
          state: "failure",
          description: STATUSES_UNAVAILABLE_DESCRIPTION,
        };
      }
      if (deployment.state === "failed") {
        return {
          state: "failure",
          description: DEPLOYMENT_FAILED_DESCRIPTION,
        };
      }
      if (deployment.state === "unavailable") {
        return {
          state: "failure",
          description: DEPLOYMENT_UNAVAILABLE_DESCRIPTION,
        };
      }
      const pendingPreviewUndo = {
        state: "pending",
        description: WAITING_FOR_PREVIEW_DESCRIPTION,
      };
      const onDemandAbsent = onDemandPreviews && deployment.absent === true;
      const summary = summarizeCommitStatuses(statuses, {
        includeCarried: true,
      });
      // A skip issued before the deployment existed is no longer evidence
      // for this head. Revoke it even when a push would normally leave the
      // pending deployment to Vercel. Never dispatch tests from this branch.
      if (
        onDemandPreviews &&
        deployment.state === "pending" &&
        !onDemandAbsent &&
        summary.latestState === "success" &&
        summary.latestKind === "skipped-none"
      ) {
        return pendingPreviewUndo;
      }
      if (eventAction === "synchronize" && !onDemandAbsent) {
        // Once Vercel records a deployment for a pushed head, its deployment
        // events own the status, as they do without on-demand previews.
        return { skipPost: true, undoDecision: pendingPreviewUndo };
      }

      const unresolvedExactPreview = findUnresolvedExactPreviewFailure(
        statuses,
        deployment,
        hasSingleEligiblePr
      );
      if (unresolvedExactPreview) {
        if (
          summary.latestState === "failure" &&
          summary.latestDescription === unresolvedExactPreview.description
        ) {
          return {
            skipPost: true,
            undoDecision: {
              state: "failure",
              description: unresolvedExactPreview.description,
            },
          };
        }
        return {
          state: "failure",
          description: unresolvedExactPreview.description,
          verifyAfterPost: true,
        };
      }
      const requestedFlows = parsedPr.flows;
      const requestedSelected = parsedPr.selected;
      if (backendPreviewRequirement === "pilot-owned")
        return { skipPost: true };
      const previewBlock = backendPreviewBlock(
        { backendPreviewRequirement, deployment },
        parsedPr
      );
      const backendPreviewRequired = backendPreviewRequirement === "required";
      const missingBackendProof =
        previewBlock === BACKEND_PREVIEW_PROOF_REQUIRED;
      if (
        previewBlock &&
        !missingBackendProof &&
        (previewBlock !== BACKEND_PREVIEW_DEPLOYMENT_REQUIRED ||
          deployment.state !== "pending")
      ) {
        return { state: "failure", description: previewBlock };
      }
      if (
        backendPreviewRequired &&
        deployment.state === "pending" &&
        summary.latestState === "success"
      ) {
        return {
          state: "pending",
          description: WAITING_FOR_PREVIEW_DESCRIPTION,
        };
      }
      const deploymentResolved =
        deployment.state === "success" || deployment.state === "skipped";

      if (requestedFlows === "none") {
        let maySkipWithoutPreview = false;
        if (onDemandAbsent) {
          const previewLabel = readPreviewLabel(pr, eventAction, eventLabel);
          if (previewLabel === "unknown") {
            return {
              state: "failure",
              description: PR_UNAVAILABLE_DESCRIPTION,
              verifyAfterPost: true,
            };
          }
          if (previewLabel === "present") {
            return {
              state: "failure",
              description: ON_DEMAND_LABEL_PREVIEW_REQUIRED,
              verifyAfterPost: true,
            };
          }
          maySkipWithoutPreview =
            backendPreviewRequirement === "not-required" &&
            !(pilotPrNumber && prNumber === pilotPrNumber) &&
            !hasOnDemandSkipBlocker(summary);
        }
        if (deploymentResolved || maySkipWithoutPreview) {
          const skippedNoneDecision = {
            state: "success",
            description: formatE2EStatusDescription({ kind: "skipped-none" }),
          };
          if (summary.latestState !== "success") {
            return skippedNoneDecision;
          }
          return {
            skipPost: true,
            satisfiedSuccess: true,
            reinstateDecision: skippedNoneDecision,
          };
        }
        if (
          summary.latestState === "failure" &&
          summary.latestDescription === INVALID_FLOWS_DESCRIPTION
        ) {
          return {
            state: "pending",
            description: WAITING_FOR_PREVIEW_DESCRIPTION,
          };
        }
        return { skipPost: true, undoDecision: pendingPreviewUndo };
      }

      const passedFlows = missingBackendProof
        ? summary.realPassedFlows.filter(
            (flow) => flow !== BACKEND_PREVIEW_FLOW
          )
        : summary.realPassedFlows;
      const missingReal = diffFlowIds(requestedSelected, passedFlows);
      if (missingReal.length === 0) {
        if (!deploymentResolved) {
          if (
            summary.latestState === "failure" &&
            summary.latestDescription === INVALID_FLOWS_DESCRIPTION
          ) {
            return {
              state: "pending",
              description: "Waiting for Vercel preview to run E2E",
            };
          }
          return { skipPost: true, undoDecision: pendingPreviewUndo };
        }
        const restoredDecision = {
          state: "success",
          description: formatE2EStatusDescription({
            kind: "restored",
            flows: summary.realPassedFlowsCsv,
          }),
        };
        if (
          summary.latestState !== "success" ||
          summary.latestKind === "skipped-none"
        ) {
          // Use `restored` (not `passed`) so persisted tentative writes from
          // sync can never be mistaken by a later process for a real run pass.
          return restoredDecision;
        }
        return {
          skipPost: true,
          satisfiedSuccess: true,
          reinstateDecision: restoredDecision,
        };
      }

      const coveringCarried = findCoveringCarriedSource(
        summary.carriedSources,
        requestedSelected
      );
      if (coveringCarried && !missingBackendProof) {
        if (!deploymentResolved) {
          if (
            summary.latestState === "failure" &&
            summary.latestDescription === INVALID_FLOWS_DESCRIPTION
          ) {
            return {
              state: "pending",
              description: "Waiting for Vercel preview to run E2E",
            };
          }
          return { skipPost: true, undoDecision: pendingPreviewUndo };
        }
        const expectedDescription = formatE2EStatusDescription({
          kind: "same-tree-passed",
          flows: coveringCarried.flowsCsv,
          sourceSha: coveringCarried.sourceSha,
        });
        const carriedDecision = {
          state: "success",
          description: expectedDescription,
        };
        if (
          summary.latestState !== "success" ||
          summary.latestDescription !== expectedDescription
        ) {
          return carriedDecision;
        }
        return {
          skipPost: true,
          satisfiedSuccess: true,
          reinstateDecision: carriedDecision,
        };
      }

      const inFlightCovered = unionFlowIds(passedFlows, summary.runningFlows);
      const coveredByRunning =
        summary.runningFlows.length > 0 &&
        diffFlowIds(requestedSelected, inFlightCovered).length === 0;
      if (coveredByRunning) {
        const activeRun = findActiveRunForFlows(summary, missingReal);
        appendSummary(
          `An in-progress Workspace E2E run already covers ${requestedFlows}`
        );
        // If an intermediate status (for example another flow's pass) sits on
        // top of the still-active run, restore `pending` preserving the active
        // run's original target_url so merge stays blocked and the run retains
        // ownership when it finishes.
        if (summary.latestState !== "pending" && activeRun) {
          return {
            state: "pending",
            description: activeRun.description,
            targetUrl: activeRun.targetUrl || runUrl,
          };
        }
        return {
          skipPost: true,
          restorePendingDescription: activeRun?.description,
          restorePendingTargetUrl: activeRun?.targetUrl,
        };
      }

      if (deployment.state === "success") {
        const dispatchFlows = backendPreviewRequired
          ? requestedFlows
          : toCanonicalFlows(missingReal);
        if (!dispatchFlows || dispatchFlows === "none") {
          return {
            state: "failure",
            description:
              "Workspace E2E could not determine missing flows; re-run this check",
          };
        }
        return {
          state: "failure",
          description:
            "PR E2E flows changed; starting Workspace E2E for missing flows",
          dispatchAction: {
            sha: headSha,
            url: deployment.previewUrl,
            ref: headRef,
            flows: dispatchFlows,
          },
        };
      }

      if (deployment.state === "skipped") {
        // Honor failures and active reruns recorded directly on the head SHA
        // before considering an older same-tree commit.
        const headFailedSet = new Set(summary.failedFlows);
        if (requestedSelected.some((id) => headFailedSet.has(id))) {
          return {
            state: "failure",
            description: "Protected preview E2E failed on this commit",
          };
        }
        const headRunningSet = new Set(summary.runningFlows);
        if (requestedSelected.some((id) => headRunningSet.has(id))) {
          const activeRun = findActiveRunForFlows(summary, missingReal);
          return {
            state: "failure",
            description:
              "Workspace E2E is still running for part of this commit; wait or deploy its Workspace preview",
            restorePendingDescription: activeRun?.description,
            restorePendingTargetUrl: activeRun?.targetUrl,
          };
        }

        const commitsRes = fetchPrCommits(prNumber);
        if (!commitsRes.ok || !Array.isArray(commitsRes.data)) {
          return {
            state: "failure",
            description:
              "Workspace E2E could not read PR commits; deploy its Workspace preview",
          };
        }
        const targetCommit = commitsRes.data.find(
          (commit) => commit?.sha === headSha
        );
        const targetTree = targetCommit?.commit?.tree?.sha ?? "";
        if (!targetTree) {
          return {
            state: "failure",
            description:
              "Head missing from this PR's commit list (GitHub lists 250 at most); deploy its Workspace preview to run E2E",
          };
        }
        const sameTreeShas = commitsRes.data
          .flatMap((commit) =>
            commit?.sha &&
            commit.sha !== headSha &&
            commit.commit?.tree?.sha === targetTree
              ? [commit.sha]
              : []
          )
          .reverse();
        for (const candidateSha of sameTreeShas) {
          const candidateStatusesRes = fetchCommitStatuses(candidateSha);
          if (!candidateStatusesRes.ok) {
            return {
              state: "failure",
              description: STATUSES_UNAVAILABLE_DESCRIPTION,
            };
          }
          const result = evaluateSameTreeCommit(
            candidateSha,
            candidateStatusesRes.data,
            requestedSelected,
            summary
          );
          if (result) {
            return result;
          }
        }
        return {
          state: "failure",
          description:
            "Vercel skipped this SHA and no E2E-tested commit has its tree; deploy its Workspace preview",
        };
      }

      // deployment.state === "pending"
      if (onDemandAbsent) {
        // Nothing will build a preview on its own, so revoke any earlier green
        // that no longer covers the selection.
        return {
          state: "failure",
          description: ON_DEMAND_FLOWS_PREVIEW_REQUIRED,
          verifyAfterPost: true,
        };
      }
      if (
        summary.latestState === "failure" &&
        summary.latestDescription === INVALID_FLOWS_DESCRIPTION
      ) {
        return {
          state: "pending",
          description: "Waiting for Vercel preview to run E2E",
        };
      }
      return { skipPost: true, undoDecision: pendingPreviewUndo };
    },
  });

  if (outcome.invalidPrError) {
    process.stderr.write(`${outcome.invalidPrError}\n`);
    process.exit(1);
  }

  if (outcome.dispatchAction) {
    const dispatchRes = runGhCapture([
      "workflow",
      "run",
      "workspace-e2e.yml",
      "--repo",
      repoSlug,
      "--ref",
      "main",
      "-f",
      `sha=${outcome.dispatchAction.sha}`,
      "-f",
      `url=${outcome.dispatchAction.url}`,
      "-f",
      `ref=${outcome.dispatchAction.ref}`,
      "-f",
      `flows=${outcome.dispatchAction.flows}`,
    ]);
    if (!dispatchRes.ok) {
      throw new Error(
        `Failed to dispatch workspace-e2e.yml: ${dispatchRes.stderr}`
      );
    }
    appendSummary(
      `Dispatched Workspace E2E for ${outcome.dispatchAction.sha.slice(0, 7)} with missing flows: \`${outcome.dispatchAction.flows}\``
    );
  }
};

const [mode] = process.argv.slice(2);
switch (mode) {
  case "publish-completed-pilot":
    await runPublishCompletedPilot();
    break;
  case "publish-final-status":
    await runPublishFinalStatus();
    break;
  case "publish-status-without-run":
    await runPublishStatusWithoutRun();
    break;
  case "sync-pr-flows":
    await runSyncPrFlows();
    break;
  default:
    process.stderr.write(
      `Unknown publish-status mode: ${mode ?? "<missing>"}\n`
    );
    process.exit(1);
}
