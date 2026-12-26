// Read a complete migration again under the consumer's own authority.
// A later run can rely on another controller only after that controller
// has finished successfully, under the same protected workflow revision.
import { publicationTokens } from "./publication-readers.mjs";
import { isDeepStrictEqual } from "node:util";
import { successfulApprovedRequest } from "./controller-evidence.mjs";
import { unusedClosureDrain } from "./drain-receipt.mjs";
import { distinctAccessTokens, evidenceDigest } from "./inventory-evidence.mjs";
import { matchesPreviewSchema, migrationReader } from "./preview-migration-contract.mjs";
import { migrationEvidence } from "./preview-migration-evidence.mjs";
import { readPreviewMigration } from "./preview-migration-journal.mjs";

export function migrationAccess(input) {
  const { receiptAccessToken, migration } = input;
  const reader = migrationReader(migration);
  if (reader) return { reader, receiptAccessToken };
}

// Include the verified installation and its reader generations in the
// dispatch. Regranting the same readers cannot revive an earlier attempt.
export const publicationDigest = ({ target, stage, record }, migration) =>
  evidenceDigest({ target, stage, migration, ...(record && { record }) });

// The live publication, claim and generation come from a new protected
// inspection. The immutable journal cannot select an endpoint or a plan.
export async function confirmedMigration({ access, context, desired, publication, generation, otherTokens }) {
  if (!access) return;
  const { reader, receiptAccessToken } = access;
  const { plan, accessToken, readSchema } = reader;
  const { request, credentials } = context;
  const tokens = [...publicationTokens(context), credentials.GH_TOKEN, credentials.NEON_API_KEY, accessToken,
    receiptAccessToken, ...otherTokens];
  if (!distinctAccessTokens(tokens) || tokens.includes(credentials.VERCEL_CLIENT_SECRET)) return;
  const { claim } = publication;
  const journal = { desired, request, accessToken };
  const intent = await readPreviewMigration({ ...journal, phase: "intent" });
  if (!intent || intent.entry.workflow_id !== claim.workflow_id ||
      intent.entry.controller_sha !== claim.workflow_sha || intent.entry.run_attempt !== "1") return;
  const original = { ...claim, run_id: intent.entry.run_id, run_attempt: "1" };
  const evidence = migrationEvidence(journal, { ...publication, claim: original }, plan, generation);
  const authorized = async () => {
    if (original.run_id !== claim.run_id && !await successfulApprovedRequest({
      claim: original, githubToken: credentials.GH_TOKEN, request,
    })) return false;
    return await unusedClosureDrain({ desired, request, accessToken: receiptAccessToken }) &&
      await matchesPreviewSchema(readSchema, evidence.permission, plan.after_digest);
  };
  const verify = async () => evidence.confirmed({ authorized, readers: context, firstIntent: intent });
  const proof = await verify();
  if (proof) return {
    proof,
    stillCurrent: async () => isDeepStrictEqual(proof, await verify()),
  };
}
