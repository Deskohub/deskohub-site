// A diagnostic for a protected controller. No result authorizes a deletion
// or proves that publishers have stopped or that teardown is complete.
import { previewQueueTopics } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { isDeepStrictEqual } from "node:util";
import { approvalRecordBytes, readPreviewApprovalRecord } from "./approval-record.mjs";
import { decimalPattern, readBuildRecord } from "./build-record.mjs";
import { readClosedPreviewPr, readOpenPreviewPr } from "./preview-pr.mjs";
import { observeClosedDeployments } from "./closed-vercel.mjs";
import { observeCloudRunResidue } from "./cloud-run-residue.mjs";
import { observeIdentityResidue } from "./identity-residue.mjs";
import { observeApprovedPreviewBranch } from "./discover-neon.mjs";
import { observeRunImageReferences } from "./run-image-references.mjs";
import { observeRepositoryImages } from "./image-tags.mjs";
import { observeManagedRegistry } from "./managed-registry.mjs";
import { accessTokenPattern, isString, unknown } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import { observePreviewStages } from "./preview-state.mjs";
import { observeProjectGrants } from "./project-grants.mjs";
import { currentBuildApproval } from "./provider-inventory.mjs";
import { readQueueGrantState } from "./queue-grant-state.mjs";
import { readQueueRemoval } from "./queue-removal-journal.mjs";
import { observeDrainQueues, observeQueueGrantTargets, observeQueuesAfterInterruptedDelete } from "./queue-inventory.mjs";
import { canonicalRef, projectIdPattern } from "./target.mjs";

const open = {
  readPr: readOpenPreviewPr, unverified: "open-pr-unverified", changed: "open-pr-changed",
  observation: (_, database) => database === "present" ? { database } : undefined,
  queues: observeDrainQueues,
  quiet: ({ queueGrants }) => queueGrants === "present"
    ? { state: "wait", database: "present", reason: "enqueue-grants-remain" }
    : { state: "observed", database: "present", queues: "no-pending-tasks", queueGrants: "absent" },
};

const closed = {
  readPr: readClosedPreviewPr, unverified: "closure-unverified", changed: "closure-changed",
  observation: ({ merged }, database) => ({ merged, database }),
  queues: observeDrainQueues,
  quiet: ({ observation }) => observation.database === "present"
    ? { ...observation, state: "wait", reason: "integration-cleanup" }
    : undefined,
};

// In-process planning only. Never hand these policy versions to a PR job.
const grantRemoval = {
  ...open,
  queues: observeQueueGrantTargets,
  quiet: ({ desired, record, before, last, grants }) => ({
    state: "planned",
    // Compare even absent queues and empty policies omitted from remove.
    queues: last,
    record,
    build: before,
    plan: {
      state: "planned",
      environment_id: desired.environment_id,
      head_sha: desired.version.head_sha,
      approval_generation: record.generation,
      build_generation: before.generation,
      remove: previewQueueTopics.flatMap((topic) => {
        const entry = last[topic];
        if (entry.state === "absent" || entry.value.enqueuers === "absent") return [];
        const { policy_etag, state_generation } = entry.value;
        return [{ topic, queue: desired.resources.queues[topic], policy_etag, state_generation,
          grant_generations: grants[topic] }];
      }),
    },
  }),
};

// Closing the API must be possible with a backlog. This observation
// authorizes no queue change. Require all workers and publishers to stay.
const admission = { ...grantRemoval };

// After closure a known retired branch is possible. Keep the queue and
// approval observations only for comparison with a prior open-PR receipt.
const closedDrain = {
  ...closed,
  observation: (identity, database) => ({ ...identity, database }),
  queues: observeQueueGrantTargets,
  quiet: (input) => ({ ...grantRemoval.quiet(input), closure: input.observation }),
};

export const verifiedDrainSample = (sample) => previewQueueTopics.every((topic) => {
  const entry = sample?.[topic];
  return entry?.state === "absent" || (entry?.state === "present" &&
    typeof entry.value?.pending === "boolean" && ["absent", "present"].includes(entry.value.enqueuers));
});

const imageSample = async (scope) => {
  const repository = await observeManagedRegistry(scope);
  if (repository.state !== "present") return { repository, images: { state: repository.state } };
  return { repository, images: await observeRepositoryImages(scope) };
};

// A missing or empty repository can still be named by a service or old
// revision. Require the same repository and image set on both sides of
// the regional scan. No image name or digest leaves this reader.
const observePreviewImages = async (scope) => {
  const before = await imageSample(scope);
  const { images, repository } = before;
  const evidence = { imageRepository: repository.state, imageTags: images.state };
  if (images.state === "unknown") return evidence;
  const tags = images.state === "present" ? images.value.tags : [];
  const references = await observeRunImageReferences({ ...scope, tags });
  if (!isDeepStrictEqual(before, await imageSample(scope))) {
    return { imageRepository: "unknown", imageTags: "unknown" };
  }
  return { ...evidence, cloudRunImageReferences: references };
};

const inspect = async ({
  desired: input, githubToken, sandboxAccessToken, neonAccessToken,
  neonProjectId, workflowId, request, vercelCredentials, expectedRecord, approvalAccessToken = sandboxAccessToken,
}, phase, { marker, released, incoming, owned } = {}) => {
  const desired = canonicalDesired(input);
  if (!desired || !canonicalRef(desired.branch.head_ref) ||
      typeof request !== "function" ||
      !isString(workflowId) || !decimalPattern.test(workflowId) ||
      !isString(neonProjectId) || !projectIdPattern.test(neonProjectId) ||
      ![githubToken, sandboxAccessToken, neonAccessToken].every(
        (token) => isString(token) && accessTokenPattern.test(token)
      )) return unknown("configuration-invalid");

  const { readPr } = phase;
  const readIdentity = () => readPr({ desired: incoming ?? desired, githubToken, request });
  const initial = await readIdentity();
  if (!initial) return unknown(phase.unverified);

  const sandbox = { request, accessToken: sandboxAccessToken };
  const approvals = () => readPreviewApprovalRecord({ request, accessToken: approvalAccessToken });
  const record = await approvals();
  if (expectedRecord !== undefined && !isDeepStrictEqual(record, expectedRecord)) return unknown("approval-changed");
  // A retired row can supply the identity only to the separate, read-only
  // residue scan. The complete live ledger must still be valid and disjoint.
  if (released && (!record || !approvalRecordBytes([...record.approvals, released]))) {
    return unknown("approval-changed");
  }
  const approval = record && currentBuildApproval(released ? [released] : record.approvals, desired);
  if (!approval || approval.neon_project_id !== neonProjectId) return unknown("approval-unverified");

  // Keep checking for stranded tasks even when a build is still claimed.
  // A claim on an older head blocks just as a claim on this head does.
  const build = () => readBuildRecord({ ...sandbox, desired, workflowId });
  const before = await build();
  const queues = () => marker
    ? observeQueuesAfterInterruptedDelete({ ...sandbox, desired }, marker)
    : phase.queues({ ...sandbox, desired });
  const first = await queues();
  // Check recorded members only for grant planning. A failed read must
  // still allow the second task sample and any stranded-work alert.
  const grantState = (queues) => readQueueGrantState({ ...sandbox, desired, queues });
  const planning = phase.queues === observeQueueGrantTargets;
  const claimedHere = owned?.claim && isDeepStrictEqual(owned, before);
  const initialGrants = planning && before && (!before.claim || claimedHere) &&
    verifiedDrainSample(first) && (phase === admission || !previewQueueTopics.some((topic) => first[topic].value?.pending))
    ? await grantState(first)
    : undefined;
  const branch = () => observeApprovedPreviewBranch({
    desired, projectId: neonProjectId, branchId: approval.neon_branch_id,
    accessToken: neonAccessToken, request,
  });
  const database = await branch();
  const last = await queues();
  const verifiedBranch = database === "present" || (phase === closedDrain && database === "absent");
  const grants = initialGrants && verifiedBranch && isDeepStrictEqual(first, last)
    ? await grantState(last)
    : undefined;
  const after = await build();
  // Drift invalidates a plan or quiet result, but cannot undo evidence
  // of pending work already observed after the approved branch disappeared.
  const recheckTarget = async () => {
    if (!isDeepStrictEqual(record, await approvals())) return unknown("approval-changed");
    if (!isDeepStrictEqual(initial, await readIdentity())) return unknown(phase.changed);
    return undefined;
  };
  const drift = await recheckTarget();
  // Earlier work may already have drained by the time Neon retired the
  // branch. A before-only observation falls through to queues-changed.
  const pending = previewQueueTopics.some((topic) => last[topic]?.value?.pending === true);
  if (pending && database === "absent") return { state: "alert", reason: "database-retired-with-work" };
  if (drift) return drift;
  if (database !== "present" && database !== "absent") return unknown("database-unverified");
  if (!before || !after) return unknown("build-unverified");
  if (!isDeepStrictEqual(before, after)) return unknown("build-changed");
  if (!verifiedDrainSample(first) || !verifiedDrainSample(last)) return unknown("queues-unverified");
  if (!isDeepStrictEqual(first, last)) return unknown("queues-changed");

  const observation = phase.observation(initial, database);
  if (!observation) return unknown("database-missing");
  if (owned && !isDeepStrictEqual(owned, before)) return unknown("build-changed");
  if (before.claim && !claimedHere) return { ...observation, state: "wait", reason: "build-owned" };
  if (pending && phase !== admission) return { ...observation, state: "wait", reason: "queue-draining" };
  if (phase === admission && !previewQueueTopics.every((topic) =>
    last[topic].value?.enqueuers === "present")) return unknown("publishers-unverified");
  if (planning) {
    if (!initialGrants || !grants) return unknown("grant-state-unverified");
    if (!isDeepStrictEqual(initialGrants, grants)) return unknown("grant-state-changed");
  }
  const queueGrants = previewQueueTopics.some((topic) => last[topic].value?.enqueuers === "present")
    ? "present" : "absent";
  const result = phase.quiet({ observation, queueGrants, desired, record, before, last, grants });
  if (result) return result;
  if (phase !== closed) return unknown("drain-unverified");

  // Only scan project metadata after the cheap closure and drain checks.
  // Never infer queue removal from the lack of pending tasks.
  const scope = { ...sandbox, desired };
  const stagesBefore = await observePreviewStages(scope);
  const [run, identity, projectGrants, images, deployments] = await Promise.all([
    observeCloudRunResidue(scope),
    observeIdentityResidue(scope),
    observeProjectGrants(scope),
    observePreviewImages(scope),
    observeClosedDeployments({ desired, approval, credentials: vercelCredentials, request }),
  ]);
  const stagesAfter = await observePreviewStages(scope);
  const databaseAfter = await branch();
  const finalQueues = await queues();
  const finalDrift = await recheckTarget();
  // An unreadable second sample cannot clear the earlier evidence of absence.
  if (databaseAfter !== "present" && previewQueueTopics.some((topic) => finalQueues[topic]?.value?.pending === true)) {
    return { state: "alert", reason: "database-retired-with-work" };
  }
  if (finalDrift) return finalDrift;
  if (databaseAfter !== database) return unknown("database-changed");
  if (!isDeepStrictEqual(last, finalQueues)) return unknown("queues-changed");
  if (!isDeepStrictEqual(before, await build())) return unknown("build-changed");

  const residue = {
    // Both stacks share the stage. Either one changing during the scan is doubt.
    alchemyStage: stagesBefore.environment === stagesAfter.environment ? stagesAfter.environment : "unknown",
    alchemyRecordStage: stagesBefore.record === stagesAfter.record ? stagesAfter.record : "unknown",
    queueGrants,
    queues: previewQueueTopics.some((topic) => last[topic].state === "present") ? "present" : "absent",
    ...run,
    ...identity,
    projectGrants,
    // Keep tag names and digests inside the reader boundary.
    ...images,
    deployments,
  };
  if (!["present", "absent"].includes(deployments)) return { ...unknown("deployments-unverified"), residue };
  if (Object.values(residue).some((state) => state !== "present" && state !== "absent")) {
    return { ...unknown("sandbox-unverified"), residue };
  }
  if (deployments === "present") return { ...observation, state: "wait", reason: "deployments-remain", residue };
  if (Object.values(residue).includes("present")) {
    return { ...observation, state: "wait", reason: "sandbox-resources-remain", residue };
  }
  return { ...observation, state: "observed", queues: "no-pending-tasks", residue };
};

export async function observePreviewClosure(options) {
  try {
    return await inspect(options, closed);
  } catch {
    return unknown("closure-unverified");
  }
}

// Repeat the residue checks after a conditional release. This phase can
// never produce a plan or supply authority to an open or closing preview.
export async function observeReleasedClosure(options, released) {
  try {
    if (released) return await inspect(options, closed, { released });
  } catch {
    return unknown("closure-unverified");
  }
  return unknown("closure-unverified");
}

// A quiet sample is not a publisher fence or permission to close the PR.
export async function observePreviewDrain(options) {
  try {
    return await inspect(options, open);
  } catch {
    return unknown("drain-unverified");
  }
}

export async function observeAdmissionSnapshot(options) {
  try {
    return await inspect(options, admission);
  } catch {
    return unknown("admission-unverified");
  }
}

export async function observeQueueGrantSnapshot(options) {
  try {
    return await inspect(options, grantRemoval);
  } catch {
    return unknown("drain-unverified");
  }
}


// A change build can inspect its own exact slot. This read-only view
// cannot prepare an IAM retirement, or stand in for an idle drain.
export async function observeChangeBuildQueues(options, owned) {
  try {
    if (owned && typeof owned.generation === "string" && decimalPattern.test(owned.generation)) {
      const current = await inspect(options, grantRemoval, { owned });
      if (current.state !== "planned") return current;
      if (!current.plan.remove.length) return current;
    }
  } catch {
    return unknown("change-build-unverified");
  }
  return unknown("change-build-unverified");
}

export async function observeClosedDrainSnapshot(options) {
  try {
    return await inspect(options, closedDrain);
  } catch {
    return unknown("drain-unverified");
  }
}

// Discover the only possible outstanding marker from protected storage.
// A missing or unreadable intent never authorizes recovery. The caller
// checks the complete chain and exact remaining stage independently.
export async function observeInterruptedQueueSnapshot(options, accessToken) {
  const { desired, request } = options;
  for (const topic of previewQueueTopics.toReversed()) {
    const intent = await readQueueRemoval({ desired, accessToken, request, topic });
    if (!intent) continue;
    const marker = {
      topic, generation: intent.entry.marker_generation, digest: intent.entry.marker_digest,
    };
    const result = await inspect(options, closedDrain, { marker });
    return result.state === "planned" ? { ...result, marker } : result;
  }
  const ordinary = await inspect(options, closedDrain);
  return ordinary.state === "alert" ? ordinary : unknown("marker-unverified");
}

// Only this view checks the open PR at a newer head. All inventory,
// including the recorded binding and build generation, stays on the
// serving head. Neither ordinary drain nor closure accepts this shortcut.
export async function observeSupersededPreview(options, next, action) {
  try {
    const incoming = canonicalDesired(next);
    const previous = canonicalDesired(options.desired);
    if (!incoming || !previous || !isDeepStrictEqual(previous.resources, incoming.resources) ||
        !isDeepStrictEqual(previous.branch, incoming.branch) ||
        previous.version.revision_tag === incoming.version.revision_tag ||
        !["frontend", "api", "queue"].includes(action)) return unknown("change-unverified");
    return await inspect(options, action === "queue" ? grantRemoval : admission, { incoming });
  } catch {
    return unknown("change-unverified");
  }
}
