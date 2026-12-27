// Protected main, Bun with the infrastructure dependencies installed. No CLI,
// provider defaults, status writes, E2E dispatch or provisioning authority.
import { registerPreviewRegistry } from "./preview-registry.ts";
import { registerPreviewProvision } from "./preview-provision.ts";
import { probePreparedPreview } from "./preview-readiness.ts";
import {
  snapshotInspectInput,
  verifyReuseRecord,
} from "./installed-readiness.mjs";
import { checkProjectQueueAccess } from "../../../../.github/actions/workspace-backend-preview/project-grants.mjs";
import { refuse } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { requestedPreview } from "./requested-preview.mjs";

const recordRefusal = (stillRequested) =>
  stillRequested()
    ? refuse("deployment-binding-unverified")
    : refuse("request-stale");

export async function observeReusePreview({
  trusted,
  current,
  plan,
  bindDatabase,
  sendFrontend,
}) {
  const { controller, requested, stillRequested } = current;
  if (typeof bindDatabase !== "function" || typeof sendFrontend !== "function") {
    return refuse("probe-unconfigured");
  }
  const prepared = await controller.prepareProbe(plan);
  if (prepared.state !== "prepared") return prepared;
  const record = await verifyReuseRecord({ trusted, current, prepared });
  if (!record) return recordRefusal(stillRequested);
  const pin = bindDatabase(prepared);
  if (!pin) return refuse("probe-unconfigured");
  const generation = await probePreparedPreview(
    { ...prepared, database: pin },
    sendFrontend
  );
  if (!generation) return refuse("probe-unverified");
  const final = await controller.recheckProbe(prepared);
  if (final.state !== "unchanged") return final;
  const changed = await checkProjectQueueAccess(current.scope);
  if (changed) return changed;
  // The rollout and project policy reads can outlive the installation.
  if (!(await record.recheck())) return recordRefusal(stillRequested);
  const { pr_number, head_sha, flows, run_e2e } = requested;
  return { state: "observed", pr_number, head_sha, generation, flows, run_e2e };
}

async function inspect(input) {
  const snapshot = snapshotInspectInput(input);
  if (!snapshot) return refuse("readiness-unverified");
  const { trusted, database, sendFrontend } = snapshot;
  const current = await requestedPreview(trusted);
  if (current.state !== "requested") return current;
  const { controller, requested, scope, stillRequested } = current;
  const plan = await controller.planRollout();
  if (plan.state === "repository-required") {
    // Registration checks the isolated Alchemy stack without applying it.
    if (!(await registerPreviewRegistry(Number(requested.pr_number)))) {
      return refuse("registry-unverified");
    }
    return stillRequested() ? plan : refuse("request-stale");
  }
  if (plan.state !== "planned") return plan;
  const blocked = await checkProjectQueueAccess(scope);
  if (blocked) return blocked;
  let result;

  if (plan.action === "provision") {
    const prepared = await controller.prepareProvision(plan);
    if (prepared.state !== "prepared") return prepared;
    const stack = await registerPreviewProvision(prepared, database);
    if (!stack) return refuse("provision-unverified");
    const final = await controller.recheckProvision(prepared);
    if (final.state !== "unchanged") return final;
    const changed = await checkProjectQueueAccess(scope);
    if (changed) return changed;
    result = { state: "provision-required", action: stack.action };
  } else {
    result = await observeReusePreview({
      trusted,
      current,
      plan,
      bindDatabase: database ? () => database : undefined,
      sendFrontend,
    });
    if (result.state !== "observed") return result;
  }
  // A plan may survive a flow edit. Neither observation can stand in for
  // a request that no longer names this head and selection.
  return stillRequested() ? result : refuse("request-stale");
}

/** Read-only observation of one requested PR. Never a dispatch or apply permit. */
export const inspectRequestedPreview = (input) =>
  inspect(input).catch(() => refuse("readiness-unverified"));
