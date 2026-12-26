import { previewCallbackOriginFingerprint } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
// Trusted main only. No CLI, default transport, workflow, or automatic release.
// All readers come from the controller, never from a candidate checkout.
import { isDeepStrictEqual } from "node:util";
import { planPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment-plan.mjs";
import { describePreviewRequest, revalidatePreviewRequest } from "../workspace-e2e-flows/preview-request.mjs";
import { isolatedBuildInputs } from "./build-inputs.mjs";
import { verifyBuildAuthority, verifyPreviewRun } from "./build-authority.mjs";
import { decimalPattern, observeBuildRecord, readBuildRecord } from "./build-record.mjs";
import { transitionBuildRecord } from "./build-record-write.mjs";
import { readPreviewServiceGrants } from "./service-grants.mjs";
import { matchesServiceRuntimes, readPreviewServiceIdentities } from "./service-state.mjs";
import { readPreviewAccountIdentities } from "./account-inventory.mjs";
import { readFoundationGrantState } from "./foundation-grants.mjs";
import { readPublishedQueues } from "./published-queues.mjs";
import { deploymentSource } from "./confirmed-deployment.mjs";
import { foundationCheckpoint } from "./foundation-controller.mjs";
import { readPreviewDatabaseSecret, readPreviewSettingsSecret } from "./environment-secret.mjs";
import { readInitialSettingsVersion, readPreviewDatabaseAccess, readPreviewDatabaseVersion, readPreviewSettingsAccess } from "./secret-version.mjs";
import { readPreviewFrontendAccess, verifyPreviewFrontendFederation } from "./frontend-access.mjs";
import { observePreviewImage } from "./image-inventory.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import { digestPattern, isObject, unknown, refuse } from "./inventory-evidence.mjs";
import { previewDeploymentBindingReader } from "./provider-discovery.mjs";
import { createInitialBuildRecord, inspectInitialBuildRecord, isInitialIdleBuild } from "./initial-build-record.mjs";
import {
  inspectInitialRepository,
  observeEmptyInitialRepository,
  observeInitialRepository,
  prepareInitialRepository,
} from "./initial-repository.mjs";
import { observeManagedRegistry } from "./managed-registry.mjs";
import { observeEnvironmentPlan, observePreviewRollout } from "./rollout-plan.mjs";
import { currentBuildApproval, previewProviderInventory } from "./provider-inventory.mjs";

// readPr returns a raw GitHub PR synchronously, like the request resolver's
// GitHub reader. Parse fresh demand even for a request accepted moments ago.
const liveRequest = (env, requested, readPr) => revalidatePreviewRequest(
  env, requested, (context) => describePreviewRequest(readPr(context.PR_NUMBER), context)
);

// Keep the choice of verifier private. No caller option can disable human
// approval on a build or a write.
async function prepareRequest(options, verifyRun) {
  const { workflowId, request, readLease, readPr, checkReview } = options;
  const { env, requested, credentials, receipt } = structuredClone({
    env: options.env, requested: options.requested,
    credentials: options.credentials, receipt: options.receipt,
  });
  const desired = canonicalDesired(requested?.environment);
  if (!desired || typeof request !== "function" || typeof readPr !== "function" ||
      typeof readLease !== "function") {
    return { refusal: refuse("controller-unconfigured") };
  }
  if (String(requested.repository_id) !== desired.resources.repository_id ||
      String(requested.pr_number) !== desired.resources.pr_number ||
      requested.head_sha !== desired.version.head_sha ||
      requested.head_ref !== desired.branch.head_ref) {
    return { refusal: refuse("request-mismatch") };
  }
  const authority = () => verifyRun({
    env, desired, workflowId, githubToken: credentials?.GH_TOKEN, request, readLease, checkReview,
  });
  const claim = await authority();
  if (!claim) return { refusal: refuse("controller-unverified") };

  const live = () => liveRequest(env, requested, readPr);
  const initial = live();
  if (!initial.ok || initial.request.head_sha !== desired.version.head_sha ||
      initial.request.head_ref !== desired.branch.head_ref ||
      String(initial.request.pr_number) !== desired.resources.pr_number) {
    return { refusal: refuse("request-stale") };
  }
  const recheck = async () =>
    isDeepStrictEqual(claim, await authority()) && isDeepStrictEqual(initial, live());
  return { env, requested, credentials, receipt, desired, claim, initial, recheck };
}

// Read-only preparation before the reviewer has seen the proposal.
export const prepareReviewRequest = (options) => prepareRequest(options, verifyPreviewRun);

/**
 * The checks every controller operation shares: the request names the
 * canonical environment, this run holds the authority and the branch lease,
 * the live PR still asks for this head and ref, and one current approval
 * binds them. Resolves to `{ refusal }` or to the verified context, with
 * `stillCurrent` to repeat the authority, approval and live checks.
 */
export async function preparePreviewBuild(options) {
  const { readApprovals } = options;
  if (typeof readApprovals !== "function") return { refusal: refuse("controller-unconfigured") };
  const context = await prepareRequest(options, verifyBuildAuthority);
  if (context.refusal) return context;
  const { desired, recheck, ...rest } = context;
  const approvals = structuredClone(await readApprovals());
  const approval = currentBuildApproval(approvals, desired);
  if (!approval) return { refusal: refuse("approval-unverified") };

  const stillCurrent = async () => {
    const current = currentBuildApproval(await readApprovals(), desired);
    return isDeepStrictEqual(approval, current) && await recheck();
  };
  return { ...rest, desired, approvals, approval, stillCurrent };
}

/**
 * First-build preparation over `preparePreviewBuild`: requires distinct
 * read-only deployment-request and closure-receipt access, pins either
 * unused deployment history or the exact confirmed deployment matching the
 * approval plus positive absence of closure drain history, and folds that
 * recheck into `stillCurrent`.
 */
async function prepareFirstBuild(options) {
  const {
    deploymentRequestToken, receiptAccessToken, approvalAccessToken, approvalWriterToken,
    sandboxAccessToken, changeAccessToken, progressAccessToken, request, workflowId,
  } = options ?? {};
  const context = await preparePreviewBuild(options);
  if (context.refusal) return context;
  const { desired, approval, stillCurrent } = context;
  const sameDeployment = await deploymentSource({
    deploymentRequestToken, receiptAccessToken, approvalAccessToken, approvalWriterToken,
    sandboxAccessToken, changeAccessToken, progressAccessToken, request, workflowId,
    credentials: context.credentials,
  }, desired, approval);
  if (!sameDeployment) return { refusal: refuse("deployment-unverified") };
  return {
    ...context,
    sameDeployment,
    stillCurrent: async () => await sameDeployment() && await stillCurrent(),
  };
}

/** The receipt this run's claim produced, bound to the current approval. */
const ownsReceipt = (receipt, claim, approval) =>
  isObject(receipt) && !Object.hasOwn(receipt, "changeGeneration") &&
  isDeepStrictEqual(receipt.claim, claim) &&
  isDeepStrictEqual(receipt.approval, approval) &&
  typeof receipt.generation === "string" &&
  decimalPattern.test(receipt.generation);

// A name and immutable tag policy can be recreated. The controller keeps
// the creation time and Alchemy row generation in its trusted receipt.
const sameRepository = async (sandbox, identity) => {
  const repository = await observeManagedRegistry(sandbox);
  return repository.state === "present" && isDeepStrictEqual(repository.value, identity);
};

// Never consume a plan or generation supplied by the dispatcher.
const planInputs = ({ approvals, credentials, requested, initial }, { accessToken, request }, workflowId) => ({
  requested,
  live: initial,
  inventory: previewProviderInventory({
    approvals, credentials, sandboxAccessToken: accessToken, buildWorkflowId: workflowId, request,
  }),
});

async function transition(operation, options) {
  const { workflowId, request, sandboxAccessToken, publishedDigest } = options;
  const context = await prepareFirstBuild(options);
  if (context.refusal) return context.refusal;
  const { receipt, desired, claim, approval } = context;

  const sandbox = { desired, accessToken: sandboxAccessToken, request };
  let generation;
  let repositoryIdentity;
  if (operation === "claim") {
    const repository = await observeManagedRegistry(sandbox);
    if (repository.state !== "present") return refuse("registry-unverified");
    repositoryIdentity = repository.value;
    const plan = await planPreviewEnvironment(planInputs(context, sandbox, workflowId));
    if (plan.action === "refuse") return refuse(plan.reason);
    if (plan.action !== "provision" || !plan.build_image) {
      return { state: "skipped", reason: plan.reason };
    }
    generation = plan.build_generation;
  } else {
    // A receipt travels only between trusted jobs of this attempt. Even a
    // valid receipt cannot release a newer generation or an unpublished tag.
    if (!ownsReceipt(receipt, claim, approval) ||
        typeof publishedDigest !== "string" || !digestPattern.test(publishedDigest)) {
      return refuse("release-unverified");
    }
    repositoryIdentity = receipt.repositoryIdentity;
    if (!await sameRepository(sandbox, repositoryIdentity)) return refuse("registry-unverified");
    const image = await observePreviewImage(sandbox);
    if (image.state !== "present" || image.value.digest !== publishedDigest) {
      return refuse("publication-unverified");
    }
    generation = receipt.generation;
  }

  const result = await transitionBuildRecord({
    operation, desired, accessToken: sandboxAccessToken, workflowId, request, claim, generation,
    authorize: async () => await sameRepository(sandbox, repositoryIdentity) && await context.stillCurrent(),
  });
  if (result.state === "claimed") {
    if (!await context.sameDeployment()) return refuse("deployment-unverified");
    return { state: "claimed", receipt: { claim, generation: result.generation, approval, repositoryIdentity } };
  }
  if (result.state === "released" && !await context.sameDeployment()) return refuse("deployment-unverified");
  return result;
}

/**
 * Shows the planner this run's own build as the only writer's slot, so the
 * plan reads as it did when the claim was taken. Any other build evidence,
 * including an idle record, another head or another generation, becomes
 * unknown and blocks the plan. The planner contract is unchanged.
 */
const asOwnSlot = (observed, claim, generation) => {
  if (!isObject(observed) || !isObject(observed.builds) || observed.builds.state !== "present") {
    return observed;
  }
  const own = [{ environment_id: claim.environment_id, head_sha: claim.head_sha }];
  const { value } = observed.builds;
  const builds = isObject(value) && value.generation === generation &&
    isDeepStrictEqual(value.in_flight, own)
    ? { state: "present", value: { generation, in_flight: [] } }
    : unknown("build-not-owned");
  return { ...observed, builds };
};

async function verify(options) {
  const { phase, workflowId, request, sandboxAccessToken } = options;
  if (phase !== "build" && phase !== "publish") return refuse("controller-unconfigured");
  const context = await prepareFirstBuild(options);
  if (context.refusal) return context.refusal;
  const { requested, credentials, receipt, desired, claim, initial, approvals, approval } = context;
  if (!ownsReceipt(receipt, claim, approval)) return refuse("receipt-unverified");

  const expected = { generation: receipt.generation, claim };
  const owned = async () => isDeepStrictEqual(
    await readBuildRecord({ desired, accessToken: sandboxAccessToken, workflowId, request }),
    expected
  );
  if (!(await owned())) return refuse("ownership-unverified");

  // A fresh plan from fresh provider reads. Only this run's slot is masked.
  const inventory = previewProviderInventory({
    approvals, credentials, sandboxAccessToken, buildWorkflowId: workflowId, request,
  });
  const plan = await planPreviewEnvironment({
    requested,
    live: initial,
    inventory: {
      observe: async (target) => asOwnSlot(await inventory.observe(target), claim, receipt.generation),
    },
  });
  if (plan.action !== "provision") return refuse(plan.reason);
  if (!plan.build_image || plan.build_generation !== receipt.generation ||
      plan.environment_id !== claim.environment_id ||
      plan.deployment_id !== approval.vercel_deployment_id ||
      plan.database_branch_id !== approval.neon_branch_id) {
    return refuse("evidence-unverified");
  }

  if (!await sameRepository({ desired, accessToken: sandboxAccessToken, request }, receipt.repositoryIdentity)) {
    return refuse("registry-unverified");
  }
  if (!(await owned())) return refuse("ownership-changed");
  if (!(await context.stillCurrent())) return refuse("checkpoint-stale");
  return phase === "build"
    ? { state: "verified", phase, inputs: isolatedBuildInputs(desired, receipt.generation) }
    : { state: "verified", phase };
}

export const claimPreviewBuild = (options) =>
  transition("claim", options).catch(() => refuse("controller-unverified"));

export const releasePreviewBuild = (options) =>
  transition("release", options).catch(() => refuse("controller-unverified"));

/**
 * Proves, without writing, that this run still owns the build it claimed:
 * call it with the claim's options, its `receipt` and `phase` (`build`
 * before the build starts, `publish` before the image is pushed). It checks
 * the run's authority and lease, the live PR, demand and approval, the exact
 * claim and generation in the build record before and after a fresh provider
 * read, the approved Vercel deployment and Neon branch, and that the image is
 * still absent with no other unknown, unsafe or pending evidence. Resolves to
 * a verified phase (with isolated inputs only for build) or a refusal. It never runs
 * anything, and says nothing about what the build produced.
 */
export const verifyPreviewBuildCheckpoint = (options) =>
  verify(options ?? {}).catch(() => refuse("controller-unverified"));

async function rolloutContext(options, neonProjectId) {
  const { request, workflowId, sandboxAccessToken: accessToken } = options;
  const discover = previewDeploymentBindingReader({ credentials: options.credentials, neonProjectId, request });
  if (!discover) return refuse("discovery-unconfigured");
  const context = await prepareFirstBuild(options);
  if (context.refusal) return context.refusal;
  const { desired, approval } = context;
  if (approval.neon_project_id !== neonProjectId) return refuse("approval-unverified");

  const sandbox = { desired, accessToken, request };
  const repository = await observeManagedRegistry(sandbox);
  if (repository.state === "unknown") return refuse("registry-unverified");
  return { state: "verified", sandbox, context, workflowId, discover, repository };
}

// The controller already compared the entire fresh rollout. Keep that
// immutable evidence through apply, even as the empty stage fills.
export async function beginFoundation(options, neonProjectId, expected, intact) {
  const input = await rolloutContext(options, neonProjectId);
  if (input.state !== "verified") return input;
  if (input.repository.state !== "present" ||
      !isDeepStrictEqual(input.repository.value, expected.repository) ||
      !isDeepStrictEqual(input.context.approval, expected.approval) ||
      typeof expected.sameDeployment !== "function" ||
      !await expected.sameDeployment() || !intact()) return refuse("rollout-changed");
  const { stillCurrent } = input.context;
  return foundationCheckpoint({
    ...input, approvalGeneration: options.approvalGeneration,
    context: {
      ...input.context,
      stillCurrent: async () => await expected.sameDeployment() && await stillCurrent(),
    },
  }, expected, intact);
}

const beforeRegistry = async (options, neonProjectId, action) => {
  const inspected = await rolloutContext(options, neonProjectId);
  if (inspected.state !== "verified") return inspected;
  if (inspected.repository.state !== "absent") return refuse("registry-unverified");
  return action(inspected);
};

// A deliberate, separate operation. An unreadable slot during planning or a
// failed claim is never a reason to run this path.
export const initializePreviewBuild = (options, neonProjectId) =>
  beforeRegistry(options, neonProjectId, createInitialBuildRecord);

// Never accept a caller's old "repository-required" report as authorization
// for an Alchemy deployment.
export const prepareRegistryCreation = (options, neonProjectId) =>
  beforeRegistry(options, neonProjectId, prepareInitialRepository);

const expectedInitialStale = (desired) => [
  ...Object.keys(desired.resources.services).map((component) => ({ component, reason: "absent" })),
  ...Object.keys(desired.resources.queues).map((topic) => ({ component: `queue:${topic}`, reason: "absent" })),
];

const matchesInitialClaimObservation = (plan, observed) =>
  isObject(observed) &&
  observed.image?.state === "absent" &&
  observed.database?.state === "present" &&
  observed.builds?.state === "present" &&
  isDeepStrictEqual(observed.builds.value?.in_flight, []) &&
  observed.builds.value?.generation === plan.build_generation;

const matchesInitialClaimPlan = (plan, desired, approval) =>
  typeof plan.build_generation === "string" &&
  decimalPattern.test(plan.build_generation) &&
  plan.environment_id === desired.environment_id &&
  plan.head_sha === desired.version.head_sha &&
  plan.deployment_id === approval.vercel_deployment_id &&
  plan.database_branch_id === approval.neon_branch_id &&
  isDeepStrictEqual(plan.desired, desired);

async function inspectInitialImage(inspected) {
  const { sandbox, context, workflowId, repository } = inspected;
  const evidence = await observeEnvironmentPlan(planInputs(context, sandbox, workflowId));
  if (evidence.state !== "observed") return evidence;
  const { plan, observed } = evidence;
  if (plan.action !== "provision" || !plan.build_image) return refuse("image-already-published");
  if (!matchesInitialClaimObservation(plan, observed) ||
      !matchesInitialClaimPlan(plan, context.desired, context.approval)) return refuse("evidence-unverified");
  if (!isDeepStrictEqual(plan.stale, expectedInitialStale(context.desired))) return refuse("preview-not-verified-empty");

  const empty = await observeEmptyInitialRepository(inspected, repository.value);
  if (empty.state !== "empty") return empty;
  if (empty.idle.generation !== plan.build_generation) return refuse("build-changed");
  if (empty.binding.database_endpoint !== observed.database.value.database_endpoint) return refuse("binding-changed");
  if (!await sameRepository(sandbox, repository.value)) return refuse("registry-unverified");
  if (!await context.stillCurrent()) return refuse("checkpoint-stale");
  return {
    state: "image-required",
    evidence: { binding: empty.binding, build: empty.idle, repository: repository.value },
  };
}

async function inspectInitialBuildPass(options, neonProjectId) {
  const inspected = await rolloutContext(options, neonProjectId);
  if (inspected.state !== "verified") return inspected;
  const { sandbox, context, workflowId, repository } = inspected;
  const review = async (state, { binding, build, repository }) => {
    if (build !== "unused" && !await isInitialIdleBuild(inspected, build)) {
      return refuse("build-history-unverified");
    }
    return {
      state,
      snapshot: {
        state, binding, build, repository,
        claim: context.claim, initial: context.initial, approval: context.approval,
      },
      sameDeployment: context.sameDeployment,
      stillCurrent: async () => isDeepStrictEqual(binding, await inspected.discover(context.desired)) &&
        await context.stillCurrent(),
    };
  };

  if (repository.state === "present") {
    const image = await inspectInitialImage(inspected);
    return image.state === "image-required" ? review(image.state, image.evidence) : image;
  }

  const record = await observeBuildRecord({ ...sandbox, workflowId });
  if (record.state === "absent") {
    const empty = await inspectInitialBuildRecord(inspected);
    if (empty.state !== "empty") return empty;
    return review("build-record-required", { binding: empty.binding, build: "unused", repository: "absent" });
  }
  if (record.state !== "present" || record.value.claim !== null) return refuse("build-unverified");
  const empty = await observeInitialRepository(inspected);
  if (empty.state !== "empty") return empty;
  if (!isDeepStrictEqual(record.value, empty.idle)) return refuse("build-changed");
  return review("repository-required", { binding: empty.binding, build: empty.idle, repository: "absent" });
}

// Read-only advisory check for a first deployment before first image
// publication. Two fresh passes must agree on every live read and generation.
export async function inspectInitialPreviewBuild(options, neonProjectId, confirmRequest) {
  const first = await inspectInitialBuildPass(options, neonProjectId);
  if (first.state === "refused") return first;
  const second = await inspectInitialBuildPass(options, neonProjectId);
  if (second.state === "refused") return second;
  if (!isDeepStrictEqual(first.snapshot, second.snapshot)) return refuse("initial-build-changed");
  // The protected request job also checks the entire deployment journal.
  // Run that extra check before the final live binding and reviewer reads.
  if (confirmRequest !== undefined && await confirmRequest() !== true) return refuse("plan-stale");
  // History can take longer than the request or lease. Finish with the
  // deployment evidence, live binding, approval, lease and PR demand.
  if (!await first.sameDeployment() || !await second.stillCurrent()) return refuse("checkpoint-stale");
  return { state: first.state };
}

// The same read-only path handles an existing image and a newly released
// publication. Neither a publication receipt nor an earlier plan is evidence.
export async function planPreviewBuildRollout(options, neonProjectId) {
  const inspected = await rolloutContext(options, neonProjectId);
  if (inspected.state !== "verified") return inspected;
  const { repository, sandbox, context, workflowId, discover } = inspected;
  if (repository.state === "absent") return inspectInitialRepository(inspected);
  const { desired, approval } = context;
  const observation = await observePreviewRollout(planInputs(context, sandbox, workflowId));
  if (observation.state !== "planned") return observation;
  const { rollout: plan, services } = observation;

  // The exact approved deployment can still exist after a newer deployment
  // supersedes it. Rediscover the current binding before returning a plan.
  const current = await discover(desired);
  if (!current || current.vercel_deployment_id !== approval.vercel_deployment_id ||
      current.neon_branch_id !== approval.neon_branch_id ||
      current.database_endpoint !== observation.writerEndpoint ||
      plan.deployment_id !== current.vercel_deployment_id ||
      plan.database_branch_id !== current.neon_branch_id) return refuse("binding-changed");
  // The issuer must distinguish deployments before even a first rollout.
  if (!(await verifyPreviewFrontendFederation(sandbox))) return refuse("frontend-federation-unverified");
  // Keep the observed services private even for provision. Replacing a
  // stale revision can leave the public list of changes identical.
  let identities = {};
  const callbackOriginDigest = previewCallbackOriginFingerprint(current.deployment_origin);
  if (plan.action === "reuse") {
    if (services["tasks-worker"]?.value?.callback_origin_digest !== callbackOriginDigest) return refuse("binding-changed");
    identities = await readServingIdentities(sandbox, services, observation.servingDatabase, plan.deployment_id);
    if (identities.state === "refused") return identities;
  }
  if (!isDeepStrictEqual(repository, await observeManagedRegistry(sandbox))) return refuse("registry-unverified");
  const record = await readBuildRecord({ ...sandbox, workflowId });
  if (record?.claim !== null || record.generation !== plan.build_generation) return refuse("build-changed");
  if (!(await context.stillCurrent())) return refuse("checkpoint-stale");
  return {
    ...observation, ...identities, repository: repository.value, approval,
    deploymentOrigin: current.deployment_origin, callbackOriginDigest, sameDeployment: context.sameDeployment,
  };
}

// The same account email can name a different principal after recreation.
// Check the settled services and principals before trusting direct grants.
async function readServingIdentities(sandbox, services, pin, deploymentId) {
  const serviceIdentities = await readPreviewServiceIdentities({ ...sandbox, services });
  if (!serviceIdentities) return refuse("services-unverified");
  const accountIdentities = await readPreviewAccountIdentities(sandbox);
  if (!matchesServiceRuntimes(serviceIdentities, accountIdentities)) return refuse("accounts-unverified");
  const foundationGrants = await readFoundationGrantState(sandbox);
  if (!foundationGrants) return refuse("foundation-grants-unverified");
  // The exact queue rows, enqueue grant rows and queue policies, never depth.
  const publishedQueues = await readPublishedQueues(sandbox);
  if (!publishedQueues) return refuse("published-queues-unverified");
  const serviceGrants = await readPreviewServiceGrants(sandbox);
  if (!serviceGrants) return refuse("service-grants-unverified");
  const frontendAccess = await readPreviewFrontendAccess({ ...sandbox, deploymentId });
  if (!frontendAccess) return refuse("frontend-access-unverified");
  const secret = await readPreviewDatabaseSecret(sandbox);
  if (!secret) return refuse("database-secret-unverified");
  const policyEtag = await readPreviewDatabaseAccess(sandbox);
  if (!policyEtag) return refuse("database-access-unverified");
  const settings = await readPreviewSettingsSecret(sandbox);
  if (!settings) return refuse("settings-secret-unverified");
  const settingsAccess = await readPreviewSettingsAccess(sandbox);
  if (!settingsAccess) return refuse("settings-access-unverified");
  const settingsVersion = await readInitialSettingsVersion(sandbox);
  if (!settingsVersion) return refuse("settings-version-unverified");
  const version = await readPreviewDatabaseVersion({ ...sandbox, version: pin.version });
  if (!version) return refuse("database-version-unverified");
  return {
    serviceIdentities, accountIdentities, foundationGrants, publishedQueues, serviceGrants, frontendAccess,
    databaseSecretIdentity: { secret, policyEtag, version },
    settingsSecretIdentity: { secret: settings, policyEtag: settingsAccess, version: settingsVersion },
  };
}

// Called only between fresh controller observations. The prior image must
// still be published under this PR's own commit tag.
export async function inspectServingRollout({ sandboxAccessToken, request }, services, prior) {
  const sandbox = { desired: prior.previous, accessToken: sandboxAccessToken, request };
  const image = await observePreviewImage(sandbox);
  if (image.state !== "present" || image.value.digest !== prior.imageDigest) return refuse("previous-image-unverified");
  return readServingIdentities(sandbox, services, prior.servingDatabase, prior.deploymentId);
}
