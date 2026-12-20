// An active protected controller collects proof from completed, separately
// authorized runs. No workflow calls this adapter. Status history can block
// a write, but can never count as coverage.
import { isDeepStrictEqual } from "node:util";
import { readPreviewStatusEvidence, writePreviewStatusEvidence } from "./preview-commit-status.mjs";
import { outcomeEvidence } from "./preview-outcome-evidence.mjs";
import { matchesStatus, statusPublication } from "./preview-status-publication.mjs";
import { previewRunAuthority, previewRunPermission } from "./preview-run-permission.mjs";

function verdict(plan, requested) {
  if (plan.state === "covered") return { kind: "passed", flows: requested.flows };
  if (plan.state === "rerun-required") return { kind: "failed", flows: plan.flows };
  if (plan.state === "preview-only") return { kind: "skipped-none", flows: "none" };
}

export async function publishVerifiedStatus(reader, history, plan, write) {
  const { proof: { demand, context } } = reader;
  const { credentials, request } = context;
  const { statusToken, dispatchJournalToken, statusJournalToken, authorizeStatus } = write;
  const result = verdict(plan, demand.requested);
  if (!result) return;
  const selection = previewRunPermission(reader, history, result.flows);
  const scope = { desired: demand.scope.desired, githubToken: credentials.GH_TOKEN, request };
  const expected = Object.freeze({ ...selection, kind: result.kind });
  const validate = previewRunAuthority(reader.proof, expected, dispatchJournalToken, statusToken, authorizeStatus,
    statusJournalToken);
  if (!validate) return;
  const evidence = () => outcomeEvidence(reader, history, expected, dispatchJournalToken);
  const digest = await evidence();
  if (!digest) return;
  const source = await readPreviewStatusEvidence(scope);
  if (!source || (result.kind === "skipped-none" && !source.canSkip)) return;
  const { before } = source;
  const decision = Object.freeze({ ...expected, evidence_digest: digest, before_digest: source.digest });
  const allowed = () => validate(decision);
  const valid = async () => await allowed() && await reader.stillPublished() &&
    digest === await evidence() && isDeepStrictEqual(history, await reader.sample()) && await allowed();
  const ledger = await statusPublication({ desired: scope.desired, target: reader.target, request,
    accessToken: statusJournalToken }, source);
  if (!ledger) return;
  const current = async (expectedHistory) => await valid() &&
    isDeepStrictEqual(expectedHistory, await readPreviewStatusEvidence(scope)) &&
    await reader.owner() === "unique" && await allowed();
  if (matchesStatus(before, decision)) {
    if (await current(source) && await ledger.confirmed() && await allowed()) {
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
  if (await ledger.confirm(accepted, observed, () => current(observed)) && await allowed()) {
    return { state: "published", ...result };
  }
}
