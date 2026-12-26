// Canonical evidence for one approved change to one PR's database. Only a
// full matching pair can show success. An intent always prevents a replay.
import { isDeepStrictEqual } from "node:util";
import { verifyApprovalContinuity } from "./approval-continuity.mjs";
import { evidenceDigest } from "./inventory-evidence.mjs";
import {
  previewMigrationSchema, readPreviewMigration, unusedPreviewMigration, writePreviewMigration,
} from "./preview-migration-journal.mjs";

const fields = ({ claim, approvalGeneration, target }, plan) => {
  const { approval, rollout, writerEndpoint } = target.expected;
  return {
    schema: previewMigrationSchema,
    repository_id: approval.repository_id,
    pr_number: approval.pr_number,
    environment_id: claim.environment_id,
    head_sha: approval.head_sha,
    head_ref: approval.head_ref,
    vercel_deployment_id: approval.vercel_deployment_id,
    neon_project_id: approval.neon_project_id,
    neon_branch_id: approval.neon_branch_id,
    writer_endpoint: writerEndpoint,
    image_digest: rollout.image_digest,
    approval_generation: approvalGeneration,
    build_generation: rollout.build_generation,
    plan_digest: plan.plan_digest,
    before_digest: plan.before_digest,
    workflow_id: claim.workflow_id,
    run_id: claim.run_id,
    run_attempt: claim.run_attempt,
    controller_sha: claim.workflow_sha,
  };
};

export function migrationEvidence(source, publication, plan, generation) {
  const subject = fields(publication, plan);
  const permission = Object.freeze({ ...subject, after_digest: plan.after_digest, generation });
  const first = { ...source, phase: "intent" };
  const last = { ...source, phase: "confirmed" };
  const intentOnly = async intent =>
    await unusedPreviewMigration(last) && isDeepStrictEqual(intent, await readPreviewMigration(first));
  const unused = async () => await unusedPreviewMigration(first) && await unusedPreviewMigration(last);

  const save = async (target, entry, authorize) => {
    const written = await writePreviewMigration({ ...target, entry, authorize });
    if (written.state !== "created") return;
    const stored = await readPreviewMigration(target);
    if (stored?.generation === written.generation && isDeepStrictEqual(stored.entry, entry) &&
        Date.parse(stored.createdAt) <= Date.now()) return stored;
  };

  const begin = async current => {
    if (!await unused() || !await current()) return;
    const entry = { ...subject, observed_at: new Date().toISOString() };
    return save(first, entry, async () => await unusedPreviewMigration(last) && await current() && await unused());
  };

  const confirmation = (intent, at) => ({
    ...intent.entry, observed_at: at, intent_generation: intent.generation,
    intent_digest: evidenceDigest(intent.entry), after_digest: plan.after_digest,
  });

  const finish = async (intent, current) => {
    if (!await intentOnly(intent) || !await current()) return;
    const at = new Date().toISOString();
    if (Date.parse(at) < Date.parse(intent.createdAt)) return;
    const entry = confirmation(intent, at);
    return save(last, entry, async () => isDeepStrictEqual(intent, await readPreviewMigration(first)) && await current());
  };

  const confirmed = async ({ authorized, written, readers, firstIntent }) => {
    const intent = await readPreviewMigration(first);
    const completion = await readPreviewMigration(last);
    if (!intent || !completion || (firstIntent && !isDeepStrictEqual(intent, firstIntent))) return false;
    const original = intent.entry.approval_generation;
    // Even matching generations are snapshots. Re-read the live ledger on
    // both sides of the journal check, including after a human decision.
    if (!readers || (written && original !== subject.approval_generation)) return false;
    const sameApproval = () => verifyApprovalContinuity({
      approval: publication.target.expected.approval,
      fromGeneration: original, toGeneration: subject.approval_generation,
      accessToken: readers.approvalAccessToken, request: readers.request,
    });
    if (Date.parse(completion.createdAt) > Date.now() ||
        Date.parse(intent.createdAt) > Date.parse(completion.entry.observed_at) ||
        !isDeepStrictEqual(intent.entry, { ...subject, approval_generation: original, observed_at: intent.entry.observed_at }) ||
        !isDeepStrictEqual(completion.entry, confirmation(intent, completion.entry.observed_at)) ||
        (written && (!isDeepStrictEqual(intent, written.intent) || !isDeepStrictEqual(completion, written.completion)))) return false;
    if (await sameApproval() && await authorized() &&
        isDeepStrictEqual(intent, await readPreviewMigration(first)) &&
        isDeepStrictEqual(completion, await readPreviewMigration(last)) && await sameApproval()) {
      return { digest: evidenceDigest({ intent, completion }), createdAt: completion.createdAt };
    }
  };
  return { permission, begin, intentOnly, finish, confirmed };
}
