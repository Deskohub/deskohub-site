// Only trusted main supplies the readers and their credentials. Bind them to
// a fresh observation of demand, independently of any event or earlier plan.
import { isDeepStrictEqual } from "node:util";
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

export async function requestedPreview(input) {
  const { readPr, request, workflowId, connectCoordinator, approvalAccessToken,
    sandboxAccessToken, deploymentRequestToken, receiptAccessToken,
    approvalWriterToken, changeAccessToken, progressAccessToken, neonProjectId } = input;
  const env = structuredClone(input.env);
  if (env?.GITHUB_REPOSITORY !== repository || typeof readPr !== "function") return refuse("request-unverified");
  const demand = resolve(env, readPr);
  if (!demand.ok) {
    return demand.reason === "no-demand" ? { state: "skipped", reason: "no-demand" } : refuse(demand.reason);
  }

  const credentials = structuredClone(input.credentials);
  const requested = await withPreviewEnvironment(demand.request);
  const controller = createPreviewBuildController({
    env, requested, credentials, workflowId, request, readPr, sandboxAccessToken,
    approvalAccessToken, deploymentRequestToken, receiptAccessToken,
    approvalWriterToken, changeAccessToken, progressAccessToken, connectCoordinator, neonProjectId,
  });
  if (!controller) return refuse("controller-unconfigured");
  return {
    state: "requested", requested, controller,
    scope: { desired: requested.environment, accessToken: sandboxAccessToken, request },
    stillRequested: () => isDeepStrictEqual(resolve(env, readPr), demand),
  };
}
