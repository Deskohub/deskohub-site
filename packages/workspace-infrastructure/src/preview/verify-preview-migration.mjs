// Offline, protected main only. Prove the direct and runtime connections
// point at the same live PR writer. Neither connection leaves this function.
import { types } from "node:util";
import * as Redacted from "effect/Redacted";
import { isPreviewConnectionPair, maxPreviewConnectionBytes } from "../../../../.github/actions/workspace-backend-preview/database-connection.mjs";
import { unknown } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { readProbedPreview } from "./probed-preview.mjs";

const unverified = () => unknown("migration-unverified");

export function copyRedactedConnection(value) {
  if (types.isProxy(value) || !Redacted.isRedacted(value)) return;
  const raw = Redacted.value(value);
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    Buffer.byteLength(raw) > maxPreviewConnectionBytes
  ) {
    return;
  }
  return Redacted.make(raw);
}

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
