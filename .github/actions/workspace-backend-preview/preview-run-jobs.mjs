// Offline proof format. The dispatcher can name the target but only protected
// main can name completed jobs after checking the deployment and generation.
// The issuing jobs do not exist yet. A title alone never credits a flow.
import { evidenceDigest, isUtcTimestamp } from "./inventory-evidence.mjs";
import { isPositiveGitHubId } from "./target.mjs";

export const previewWorkflow = "workspace-e2e.yml";
export const previewWorkflowPath = /^\.github\/workflows\/workspace-e2e\.yml(?:@(?:refs\/heads\/)?main)?$/;

export const activePreviewWorkflow = (body, workflowId) =>
  body?.id === Number(workflowId) && body.path === ".github/workflows/" + previewWorkflow &&
  body.state === "active";

export const previewRunName = "Workspace preview E2E";
const prefix = " " + previewRunName + " ";

export const previewRunTargetKey = target => evidenceDigest(["workspace-preview-e2e/v1", target]);

const ordered = (earlier, later) =>
  isUtcTimestamp(earlier) && isUtcTimestamp(later) && earlier <= later;

function completedJobs(jobs, run, proof) {
  const proofs = new Map();
  const ids = new Set();
  for (const job of jobs) {
    if (!isPositiveGitHubId(job?.id) || ids.has(job.id) || typeof job.name !== "string" ||
        job.run_id !== run.id || job.run_attempt !== run.run_attempt ||
        job.head_sha !== run.head_sha || job.status !== "completed") return;
    ids.add(job.id);
    // Other jobs (e.g. preparing dependencies) supply no evidence.
    if (!job.name.includes(prefix.trim())) continue;
    const [phase, digest] = job.name.split(prefix);
    if (!["Verify", "Exercise", "Confirm", "Supersede"].includes(phase) ||
        digest !== proof || job.name !== phase + prefix + digest || proofs.has(phase) ||
        !ordered(run.run_started_at, job.started_at) || !ordered(job.started_at, job.completed_at) ||
        !ordered(job.completed_at, run.updated_at)) return;
    proofs.set(phase, job);
  }
  return proofs;
}

export const previewJobProof = (key, flows, run) =>
  evidenceDigest([key, flows, run.workflow_id, run.head_sha, run.id, run.run_attempt]);

/** Only an ordered, complete proof of this attempt can yield a result. */
export function previewRunOutcome(jobs, run, key, flows) {
  const proof = previewJobProof(key, flows, run);
  const phases = completedJobs(jobs, run, proof);
  if (!phases) return;
  if (phases.has("Supersede")) {
    if (phases.size === 1 && phases.get("Supersede").conclusion === "success" &&
        run.conclusion === "success") return "superseded";
    return;
  }
  const verify = phases.get("Verify");
  const exercise = phases.get("Exercise");
  if (verify?.conclusion !== "success" || !ordered(verify.completed_at, exercise?.started_at)) return;
  if (run.conclusion === "failure" && exercise.conclusion === "failure" && phases.size === 2) return "failed";
  const confirm = phases.get("Confirm");
  if (run.conclusion === "success" && exercise.conclusion === "success" &&
      confirm?.conclusion === "success" && ordered(exercise.completed_at, confirm.started_at)) return "passed";
}
