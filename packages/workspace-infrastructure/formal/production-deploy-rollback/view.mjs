export const title = "Production deployment and rollback";

const labels = {
  prepare: "Prepare candidates and record baselines",
  migrate: "Run production migrations",
  stageVercel: "Probe staged Vercel readiness",
  promoteGCP: "Promote Cloud Run and update workers",
  checkGCP: "Check promoted Cloud Run health",
  promoteVercel: "Promote Vercel",
  smoke: "Check canonical Vercel and live Cloud Run",
  confirm: "Record that the checks passed",
  released: "Release verified",
  recover: "Recover attempted promotions",
  restored: "Recorded baselines restored",
  recoveryNeeded: "Manual recovery needed",
  lost: "Runner lost",
};

export const state = ({ phase }) => labels[phase];

export function step(action, from, to) {
  if (action === "Fail") return "step fails or is interrupted";
  if (action === "Lose") return "runner is lost";
  if (action === "Done") return "workflow ends";
  if (from.phase === "recover") {
    return to.phase === "recoveryNeeded" ? "restore could not be verified" : "restores verified";
  }
  if (from.phase === "stageVercel") {
    return to.phase === "promoteGCP" ? "checks pass [GCP enabled]" : "checks pass [GCP disabled]";
  }
  return "step succeeds";
}
