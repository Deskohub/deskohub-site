// Protected main, Bun with the infrastructure dependencies installed. No CLI,
// provider defaults, status writes, E2E dispatch or provisioning authority.
import { isDeepStrictEqual } from "node:util";
import { probePreparedPreview } from "./preview-readiness.ts";
import {
  describePreviewRequest,
  resolvePreviewRequest,
  withPreviewEnvironment,
} from "../../../../.github/actions/workspace-e2e-flows/preview-request.mjs";
import { refuse } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { createPreviewBuildController } from "../../../../.github/actions/workspace-backend-preview/preview-build-controller.mjs";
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

const inspectProvision = async (controller, plan) => {
  // Both inspections validate their complete change sets. Never turn a
  // partial rollout into an update or fall back from one check to the other.
  if (plan.services.some(({ change }) => change === "update")) {
    const result = await controller.inspectUpdate(plan);
    return result.state === "consistent" ? { state: "provision-required", action: "update" } : result;
  }
  const result = await controller.inspectInitialProvision(plan);
  return result.state === "empty" ? { state: "provision-required", action: "create" } : result;
};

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
  if (plan.action === "provision") return inspectProvision(controller, plan);
  if (!database || typeof sendFrontend !== "function") return refuse("probe-unconfigured");

  const prepared = await controller.prepareProbe(plan);
  if (prepared.state !== "prepared") return prepared;
  const generation = await probePreparedPreview({ ...prepared, database }, sendFrontend);
  if (!generation) return refuse("probe-unverified");
  const final = await controller.recheckProbe(prepared);
  if (final.state !== "unchanged") return final;
  // The rollout intentionally survives a flow edit. This particular result
  // names one selection, so insist that it still matches the live PR.
  if (!isDeepStrictEqual(resolve(env, readPr), demand)) return refuse("request-stale");
  const { pr_number, head_sha, flows, run_e2e } = requested;
  return { state: "observed", pr_number, head_sha, generation, flows, run_e2e };
}

/** Read-only observation of one requested PR. Never a dispatch or apply permit. */
export const inspectRequestedPreview = (input) =>
  inspect(input).catch(() => refuse("readiness-unverified"));
