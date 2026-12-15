// Trusted main only. No CLI, default transport, workflow, or automatic release.
// All readers come from the controller, never from a candidate checkout.
import { isDeepStrictEqual } from "node:util";
import { planPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment-plan.mjs";
import { describePreviewRequest, revalidatePreviewRequest } from "../workspace-e2e-flows/preview-request.mjs";
import { verifyBuildAuthority } from "./build-authority.mjs";
import { transitionBuildRecord } from "./build-record-write.mjs";
import { observePreviewImage } from "./image-inventory.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import { digestPattern } from "./inventory-evidence.mjs";
import { currentBuildApproval, previewProviderInventory } from "./provider-inventory.mjs";

const refuse = (reason) => ({ state: "refused", reason });

// readPr returns a raw GitHub PR synchronously, like the request resolver's
// GitHub reader. Parse fresh demand even for a request accepted moments ago.
const liveRequest = (env, requested, readPr) => revalidatePreviewRequest(
  env, requested, (context) => describePreviewRequest(readPr(context.PR_NUMBER), context)
);

async function transition(operation, options) {
  const {
    workflowId, request, readApprovals, readLease, readPr, sandboxAccessToken,
    publishedDigest,
  } = options;
  const { env, requested, credentials, receipt } = structuredClone({
    env: options.env, requested: options.requested,
    credentials: options.credentials, receipt: options.receipt,
  });
  const desired = canonicalDesired(requested?.environment);
  if (!desired || typeof request !== "function" || typeof readPr !== "function" ||
      typeof readApprovals !== "function" || typeof readLease !== "function") {
    return refuse("controller-unconfigured");
  }
  if (String(requested.repository_id) !== desired.resources.repository_id ||
      String(requested.pr_number) !== desired.resources.pr_number ||
      requested.head_sha !== desired.version.head_sha ||
      requested.head_ref !== desired.branch.head_ref) {
    return refuse("request-mismatch");
  }
  const authority = () => verifyBuildAuthority({
    env, desired, workflowId, githubToken: credentials.GH_TOKEN, request, readLease,
  });
  const claim = await authority();
  if (!claim) return refuse("controller-unverified");

  const live = () => liveRequest(env, requested, readPr);
  const initial = live();
  if (!initial.ok || initial.request.head_sha !== desired.version.head_sha ||
      initial.request.head_ref !== desired.branch.head_ref ||
      String(initial.request.pr_number) !== desired.resources.pr_number) {
    return refuse("request-stale");
  }
  const approvals = structuredClone(await readApprovals());
  const approval = currentBuildApproval(approvals, desired);
  if (!approval) return refuse("approval-unverified");

  let generation;
  if (operation === "claim") {
    // Never consume a plan or generation supplied by the dispatcher.
    const inventory = previewProviderInventory({
      approvals, credentials, sandboxAccessToken, buildWorkflowId: workflowId, request,
    });
    const plan = await planPreviewEnvironment({ requested, live: initial, inventory });
    if (plan.action === "refuse") return refuse(plan.reason);
    if (plan.action !== "provision" || !plan.build_image) {
      return { state: "skipped", reason: plan.reason };
    }
    generation = plan.build_generation;
  } else {
    // A receipt travels only between trusted jobs of this attempt. Even a
    // valid receipt cannot release a newer generation or an unpublished tag.
    if (!isDeepStrictEqual(receipt?.claim, claim) ||
        !isDeepStrictEqual(receipt?.approval, approval) ||
        typeof publishedDigest !== "string" || !digestPattern.test(publishedDigest)) {
      return refuse("release-unverified");
    }
    const image = await observePreviewImage({ desired, accessToken: sandboxAccessToken, request });
    if (image.state !== "present" || image.value.digest !== publishedDigest) {
      return refuse("publication-unverified");
    }
    generation = receipt.generation;
  }

  const result = await transitionBuildRecord({
    operation, desired, accessToken: sandboxAccessToken, workflowId, request, claim, generation,
    authorize: async () => {
      const current = currentBuildApproval(await readApprovals(), desired);
      if (!isDeepStrictEqual(approval, current) || !isDeepStrictEqual(claim, await authority())) {
        return false;
      }
      return isDeepStrictEqual(initial, live());
    },
  });
  if (result.state === "claimed") {
    return { state: "claimed", receipt: { claim, generation: result.generation, approval } };
  }
  return result;
}

export const claimPreviewBuild = (options) =>
  transition("claim", options).catch(() => refuse("controller-unverified"));

export const releasePreviewBuild = (options) =>
  transition("release", options).catch(() => refuse("controller-unverified"));
