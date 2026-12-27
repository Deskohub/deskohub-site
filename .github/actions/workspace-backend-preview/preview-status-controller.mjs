// An active protected controller collects proof from completed, separately
// authorized runs. No workflow calls this adapter. Status history can block
// a write, but can never count as coverage.
import { isDeepStrictEqual } from "node:util";
import { readPreviewStatusEvidence, writePreviewStatusEvidence } from "./preview-commit-status.mjs";
import { outcomeEvidence } from "./preview-outcome-evidence.mjs";
import { matchesStatus, readSettledStatusLedger, statusPublication } from "./preview-status-publication.mjs";
import { currentPreviewRun, previewRunAuthority, previewRunPermission } from "./preview-run-permission.mjs";

function verdict(plan, requested) {
  if (plan.state === "covered") return { kind: "passed", flows: requested.flows };
  if (plan.state === "rerun-required") return { kind: "failed", flows: plan.flows };
  if (plan.state === "preview-only") return { kind: "skipped-none", flows: "none" };
}

function statusCandidate(reader, history, plan, dispatchJournalToken) {
  const { proof: { demand, context } } = reader;
  const { credentials, request } = context;
  const result = verdict(plan, demand.requested);
  if (!result) return;
  const selection = previewRunPermission(reader, history, result.flows);
  const scope = { desired: demand.scope.desired, githubToken: credentials.GH_TOKEN, request };
  const expected = Object.freeze({ ...selection, kind: result.kind });
  const evidence = () => outcomeEvidence(reader, history, expected, dispatchJournalToken);
  return { scope, expected, evidence, result };
}

// Both jobs must observe the same proof and GitHub history. Only the publisher
// can ask an operator for a decision or bind that decision to a write.
async function statusEvidence(reader, history, candidate, check) {
  if (!check) return;
  const { scope, expected, result, evidence } = candidate;
  const digest = await evidence();
  if (!digest) return;
  const source = await readPreviewStatusEvidence(scope);
  if (!source || (result.kind === "skipped-none" && !source.canSkip)) return;
  const decision = Object.freeze({ ...expected, evidence_digest: digest, before_digest: source.digest });
  const allowed = () => check(decision);
  const valid = async () => await allowed() && await reader.stillPublished() &&
    digest === await evidence() && isDeepStrictEqual(history, await reader.sample()) && await allowed();
  const current = async (expectedHistory) => await valid() &&
    isDeepStrictEqual(expectedHistory, await readPreviewStatusEvidence(scope)) &&
    await reader.owner() === "unique" && await allowed();
  return { source, decision, allowed, valid, current };
}

const journalReader = ({ scope }, reader, accessToken) => ({
  desired: scope.desired, target: reader.target, request: scope.request, accessToken,
});

export async function reviewVerifiedStatus(reader, history, plan, { dispatchJournalToken, statusJournalToken }) {
  const candidate = statusCandidate(reader, history, plan, dispatchJournalToken);
  if (!candidate) return;
  const active = currentPreviewRun(reader.proof, candidate.expected, dispatchJournalToken, statusJournalToken);
  const observed = await statusEvidence(reader, history, candidate, active);
  if (!observed) return;
  const { source, decision, current } = observed;
  const ledger = await readSettledStatusLedger(journalReader(candidate, reader, statusJournalToken), source);
  if (!ledger || !await current(source)) return;
  const confirmed = matchesStatus(source.before, decision);
  const unchanged = confirmed ? await ledger.confirmed(decision, reader.proof) : await ledger.unchanged();
  // Receipt verification may outlast the status we saw before it began.
  if (unchanged && await current(source)) {
    return { state: confirmed ? "status-confirmed" : "review-status", ...candidate.result };
  }
}

export async function publishVerifiedStatus(reader, history, plan, write) {
  const { statusToken, dispatchJournalToken, statusJournalToken, authorizeStatus } = write;
  const candidate = statusCandidate(reader, history, plan, dispatchJournalToken);
  if (!candidate) return;
  const { scope, result, expected } = candidate;
  const validate = previewRunAuthority(reader.proof, expected, dispatchJournalToken, statusToken, authorizeStatus,
    statusJournalToken);
  const observedEvidence = await statusEvidence(reader, history, candidate, validate);
  if (!observedEvidence) return;
  const { source, decision, allowed, valid, current } = observedEvidence;
  const { before } = source;
  const ledger = await statusPublication(journalReader(candidate, reader, statusJournalToken), source);
  if (!ledger) return;
  if (matchesStatus(before, decision)) {
    if (await current(source) && await ledger.confirmed(decision, reader.proof) && await current(source)) {
      return { state: "unchanged", ...result };
    }
    return;
  }
  const accepted = await writePreviewStatusEvidence({
    ...scope, before, runId: decision.run_id, statusToken, authorize: valid, ...result,
    recheck: async () => await ledger.reserve(decision, () => current(source)) && await allowed(),
  }, source.digest);
  if (!accepted) return;
  const observed = await readPreviewStatusEvidence(scope);
  if (await ledger.confirm(accepted, observed, () => current(observed)) && await current(observed)) {
    return { state: "published", ...result };
  }
}
