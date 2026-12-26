// Protected main only. Both adapters are supplied by the controller. No
// workflow, CLI, automatic retry or recovery path consumes these inputs.
import { isAbsolute } from "node:path";
import { releasePreviewBuild, verifyPreviewBuildCheckpoint } from "./build-controller.mjs";
import { transitionBuildRecord } from "./build-record-write.mjs";
import { changedBuildSource, changedCheckpoint, releaseChangedBuild } from "./changed-build.mjs";
import { deploymentSource } from "./confirmed-deployment.mjs";
import { digestPattern, refuse } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";

async function publish(options, change) {
  const { stageArtifact, pushImage, request, workflowId, sandboxAccessToken: accessToken } = options;
  if (typeof stageArtifact !== "function" || typeof pushImage !== "function") {
    return refuse("publisher-unconfigured");
  }
  // Pin controller data before awaiting any reader. Never accept a destination,
  // receipt or publication digest from the candidate's artifact.
  const context = {
    ...structuredClone({
      env: options.env, requested: options.requested, credentials: options.credentials,
      receipt: options.receipt,
    }),
    request, workflowId, sandboxAccessToken: accessToken,
    approvalAccessToken: options.approvalAccessToken,
    approvalWriterToken: options.approvalWriterToken,
    changeAccessToken: options.changeAccessToken,
    progressAccessToken: options.progressAccessToken,
    deploymentRequestToken: options.deploymentRequestToken,
    receiptAccessToken: options.receiptAccessToken,
    readLease: options.readLease, readPr: options.readPr, readApprovals: options.readApprovals,
    phase: "publish",
  };
  const desired = canonicalDesired(context.requested?.environment);
  const check = () => change
    ? changedCheckpoint(change, "publish", context.receipt)
    : verifyPreviewBuildCheckpoint(context);
  const initial = await check();
  if (initial.state !== "verified") return initial;
  const { receipt } = context;
  const sameDeployment = change ? async () => true : await deploymentSource(context, desired, receipt.approval);
  if (!sameDeployment) return refuse("deployment-unverified");
  const verified = async () => {
    const result = await check();
    if (result.state !== "verified") return result;
    return await sameDeployment() ? result : refuse("deployment-unverified");
  };
  const { claim, generation } = receipt;
  let staged;
  try {
    staged = await stageArtifact({ claim: structuredClone(claim), generation });
  } catch {
    return refuse("artifact-unverified");
  }
  const { archive, archiveDigest } = staged ?? {};
  if (typeof archive !== "string" || !isAbsolute(archive) ||
      typeof archiveDigest !== "string" || !digestPattern.test("sha256:" + archiveDigest)) {
    return refuse("artifact-unverified");
  }

  // Consume the original receipt once, even if a publisher subsequently
  // loses its response. Never expose the replacement generation on failure.
  const reservation = await transitionBuildRecord({
    operation: "publish", desired, accessToken, workflowId, request, claim, generation,
    authorize: async () => (await verified()).state === "verified",
  });
  if (reservation.state !== "publishing") return reservation;
  context.receipt = { ...receipt, generation: reservation.generation };
  const final = await verified();
  if (final.state !== "verified") return final;

  let publishedDigest;
  try {
    publishedDigest = await pushImage({ desired, archive, archiveDigest, accessToken });
  } catch {
    return refuse("publication-unconfirmed");
  }
  if (typeof publishedDigest !== "string" || !digestPattern.test(publishedDigest)) {
    return refuse("publication-unconfirmed");
  }
  const release = change
    ? await releaseChangedBuild(change, context.receipt, publishedDigest)
    : await releasePreviewBuild({ ...context, publishedDigest });
  if (release.state !== "released") return release;
  if (!await sameDeployment()) return refuse("deployment-unverified");
  return { state: "published", digest: publishedDigest };
}

export const publishPreviewBuild = (options) =>
  publish(options).catch(() => refuse("publication-unconfirmed"));

// A separate entry point. No property of an ordinary build can turn on
// change checks, and an unavailable handoff cannot use ordinary checks.
export async function publishChangedBuild(options) {
  try {
    const source = changedBuildSource(options);
    if (source) {
      const { stageArtifact, pushImage, receipt } = options;
      return await publish({ ...source.context, stageArtifact, pushImage, receipt }, source);
    }
  } catch {
    return refuse("publication-unconfirmed");
  }
  return refuse("change-build-unverified");
}
