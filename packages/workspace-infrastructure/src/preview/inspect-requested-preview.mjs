// Protected main, Bun with the infrastructure dependencies installed. No CLI,
// provider defaults, status writes, E2E dispatch or provisioning authority.
import { isDeepStrictEqual } from "node:util";
import { registerPreviewProvision } from "./preview-provision.ts";
import { probePreparedPreview } from "./preview-readiness.ts";
import {
  describePreviewRequest,
  resolvePreviewRequest,
  withPreviewEnvironment,
} from "../../../../.github/actions/workspace-e2e-flows/preview-request.mjs";
import { refuse } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { createPreviewBuildController } from "../../../../.github/actions/workspace-backend-preview/preview-build-controller.mjs";
import { observeProjectQueueEnqueuers } from "../../../../.github/actions/workspace-backend-preview/project-grants.mjs";
import { repository } from "../../../../.github/actions/workspace-backend-preview/target.mjs";

// The event is only a wake-up. Never consume a serialized request, plan,
// target, or earlier successful probe as evidence of current demand.
const resolve = (env, readPr) => resolvePreviewRequest(env, (context) => {
  const pr = readPr(context.PR_NUMBER);
  const current = describePreviewRequest(pr, context);
  if ((current.ok || current.reason === "no-demand") && pr.head.sha !== context.HEAD_SHA) {
    return { ok: false, reason: "head-moved" };
  }
  return current;
});

// Project grants are inherited by every queue. A clean per-queue policy
// alone cannot exclude a shared runtime with this role on the project.
async function checkProjectQueueAccess(scope) {
  const grant = await observeProjectQueueEnqueuers(scope);
  if (grant === "absent") return undefined;
  return refuse(grant === "present" ? "project-queue-enqueuer" : "project-queue-unverified");
}

async function inspect(input) {
  const { readPr, request, workflowId, connectCoordinator, approvalAccessToken,
    sandboxAccessToken, neonProjectId, sendFrontend } = input;
  const env = structuredClone(input.env);
  if (env?.GITHUB_REPOSITORY !== repository || typeof readPr !== "function") return refuse("request-unverified");
  const demand = resolve(env, readPr);
  if (!demand.ok) {
    return demand.reason === "no-demand" ? { state: "skipped", reason: "no-demand" } : refuse(demand.reason);
  }

  const { credentials, database } = structuredClone({ credentials: input.credentials, database: input.database });
  const requested = await withPreviewEnvironment(demand.request);
  const controller = createPreviewBuildController({
    env, requested, credentials, workflowId, request, readPr, sandboxAccessToken,
    approvalAccessToken, connectCoordinator, neonProjectId,
  });
  if (!controller) return refuse("controller-unconfigured");
  const plan = await controller.planRollout();
  if (plan.state !== "planned") return plan;
  const scope = { desired: requested.environment, accessToken: sandboxAccessToken, request };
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
    result = { state: "provision-required", action: stack.action };
  } else {
    if (!database || typeof sendFrontend !== "function") return refuse("probe-unconfigured");
    const prepared = await controller.prepareProbe(plan);
    if (prepared.state !== "prepared") return prepared;
    const generation = await probePreparedPreview({ ...prepared, database }, sendFrontend);
    if (!generation) return refuse("probe-unverified");
    const final = await controller.recheckProbe(prepared);
    if (final.state !== "unchanged") return final;
    const { pr_number, head_sha, flows, run_e2e } = requested;
    result = { state: "observed", pr_number, head_sha, generation, flows, run_e2e };
  }
  const changed = await checkProjectQueueAccess(scope);
  if (changed) return changed;
  // A plan may survive a flow edit. Neither observation can stand in for
  // a request that no longer names this head and selection.
  return isDeepStrictEqual(resolve(env, readPr), demand) ? result : refuse("request-stale");
}

/** Read-only observation of one requested PR. Never a dispatch or apply permit. */
export const inspectRequestedPreview = (input) =>
  inspect(input).catch(() => refuse("readiness-unverified"));
