// Offline, protected main only. Prove the direct and runtime connections
// point at the same live PR writer. Neither connection leaves this function.
import { isDeepStrictEqual } from "node:util";
import * as Redacted from "effect/Redacted";
import { copyClosureDispatch } from "../../../../.github/actions/workspace-backend-preview/closure-controller.mjs";
import { isPreviewConnectionPair } from "../../../../.github/actions/workspace-backend-preview/database-connection.mjs";
import { unknown } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { observePublishedPreview } from "../../../../.github/actions/workspace-backend-preview/published-preview.mjs";
import { probeUpdatedPreview } from "./preview-readiness.ts";
import { requestedPreview } from "./requested-preview.mjs";

const unverified = () => unknown("migration-unverified");

export async function verifyPreviewMigration(input) {
  try {
    const { readPr, sendFrontend, direct, pooled } = input;
    const dispatch = copyClosureDispatch(input);
    if (!dispatch) return unverified();
    const context = { ...dispatch, readPr };
    const demand = await requestedPreview(context);
    if (demand.state === "skipped") return demand;
    if (demand.state !== "requested") return unverified();
    if (typeof sendFrontend !== "function" || !Redacted.isRedacted(direct) || !Redacted.isRedacted(pooled)) {
      return unverified();
    }
    const inspect = () => observePublishedPreview(context, demand);
    const before = await inspect();
    if (!before) return unverified();
    const { bindings, expected } = before.target;
    const matches = () => isPreviewConnectionPair({
      direct: Redacted.value(direct), pooled: Redacted.value(pooled), databaseEndpoint: expected.writerEndpoint,
    });
    if (!matches()) return unverified();
    const generation = await probeUpdatedPreview(bindings, expected.deploymentOrigin, sendFrontend);
    if (!generation || !isDeepStrictEqual(before, await inspect()) || !matches()) return unverified();
    const { pr_number, head_sha, flows, run_e2e } = demand.requested;
    return { state: "verified", pr_number, head_sha, deployment_id: expected.rollout.deployment_id,
      generation, flows, run_e2e };
  } catch {
    return unverified();
  }
}
