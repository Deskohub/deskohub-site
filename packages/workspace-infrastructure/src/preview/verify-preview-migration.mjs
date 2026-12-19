// Offline, protected main only. Prove the direct and runtime connections
// point at the same live PR writer. Neither connection leaves this function.
import * as Redacted from "effect/Redacted";
import { isPreviewConnectionPair } from "../../../../.github/actions/workspace-backend-preview/database-connection.mjs";
import { unknown } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { readProbedPreview } from "./probed-preview.mjs";

const unverified = () => unknown("migration-unverified");

export function previewWriterCheck({ direct, pooled }) {
  return Redacted.isRedacted(direct) && Redacted.isRedacted(pooled)
    ? databaseEndpoint => isPreviewConnectionPair({
        direct: Redacted.value(direct), pooled: Redacted.value(pooled), databaseEndpoint,
      })
    : null;
}

export async function verifyPreviewMigration(input) {
  try {
    const matches = previewWriterCheck(input);
    const proof = await readProbedPreview(input, matches);
    if (!proof || proof.state === "skipped") return proof ?? unverified();
    const { generation, publication, demand } = proof;
    const { expected } = publication.target;
    const { pr_number, head_sha, flows, run_e2e } = demand.requested;
    return { state: "verified", pr_number, head_sha, deployment_id: expected.rollout.deployment_id,
      generation, flows, run_e2e };
  } catch {
    return unverified();
  }
}
