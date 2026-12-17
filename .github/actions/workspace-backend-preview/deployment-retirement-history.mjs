// The first complete inventory is fixed before any deletion. Once sealed,
// progress is exactly its remaining suffix. A missing deployment alone
// cannot stand in for its intent, and a pending intent cannot be replayed.
import { isDeepStrictEqual } from "node:util";
import { readDeploymentRecord } from "./closed-vercel.mjs";
import {
  readDeploymentPlan, readDeploymentRemoval, unusedDeploymentPlan, unusedDeploymentRemoval,
} from "./deployment-retirement-journal.mjs";
import {deploymentPlanSchema, deploymentRemovalSchema} from "./deployment-retirement-record.mjs";
import { evidenceDigest } from "./inventory-evidence.mjs";


export const deploymentJournal = ({scope, context}) => ({
  desired: scope.reader.desired, accessToken: context.deploymentJournalAccessToken, request: context.request,
});

const common = ({scope, snapshot, progress}, schema) => {
  const { claim, closure } = snapshot;
  return {
    schema, repository_id: claim.repository_id, pr_number: claim.pr_number, environment_id: claim.environment_id,
    head_sha: claim.head_sha, approval_digest: evidenceDigest(scope.approval),
    cloud_generation: progress.previous.generation, cloud_digest: progress.previous.digest,
    workflow_id: claim.workflow_id, run_id: claim.run_id, run_attempt: claim.run_attempt,
    controller_sha: claim.workflow_sha, closed_at: closure.closed_at, observed_at: new Date().toISOString(),
  };
};

export const deploymentPlan = (cloud, deployments) => ({
  ...common(cloud, deploymentPlanSchema), deployments,
});

export const deploymentIntent = (cloud, plan, id) => ({
  ...common(cloud, deploymentRemovalSchema), deployment_id: id,
  plan_generation: plan.generation, plan_digest: evidenceDigest(plan.entry),
});

// Each protected dispatch may come from a newer main. The retained writer
// identity, attempt, timestamps and original bytes are checked by the journal.
function matches(stored, expected, earliest) {
  if (!stored || Date.parse(stored.createdAt) > Date.now()) return false;
  const {run_id,controller_sha,observed_at} = stored.entry;
  return Date.parse(observed_at) >= Date.parse(earliest) &&
    isDeepStrictEqual(stored.entry, {...expected,run_id,controller_sha,observed_at});
}

const absent = async ({request,accessToken}, id) =>
  (await readDeploymentRecord(id,accessToken,request))?.state === "absent";

async function verifiedIntents(cloud, metadata, plan, count, pending) {
  const intents = [];
  let previous = plan.createdAt;
  for (const [index, {id}] of plan.entry.deployments.entries()) {
    const source = {...deploymentJournal(cloud),deploymentId:id};
    if (index >= count && !(index === count && pending)) {
      if (!await unusedDeploymentRemoval(source)) return;
      continue;
    }
    const stored = await readDeploymentRemoval(source);
    if (!matches(stored, deploymentIntent(cloud,plan,id), previous)) return;
    if (index === count) {
      if (!isDeepStrictEqual(pending,stored)) return;
    } else {
      if (!await absent(metadata,id)) return;
      intents.push(stored);
    }
    previous = stored.createdAt;
  }
  return intents;
}

// Only the invocation which just wrote this exact intent may observe a
// still-present target with an intent. Every future call requires absence.
export async function deploymentProgress(cloud, metadata, deployments, pending) {
  const source = deploymentJournal(cloud);
  if (await unusedDeploymentPlan(source)) {
    if (pending) return;
    for (const {id,createdAt} of deployments) {
      if (createdAt > Date.parse(cloud.snapshot.closure.closed_at) ||
          !await unusedDeploymentRemoval({...source,deploymentId:id})) return;
    }
    return {plan:null,intents:[],deployments};
  }
  const plan = await readDeploymentPlan(source);
  if (!plan || !matches(plan, deploymentPlan(cloud,plan.entry.deployments),cloud.progress.previous.createdAt)) return;
  const count = plan.entry.deployments.length - deployments.length;
  if (count < 0 || !isDeepStrictEqual(plan.entry.deployments.slice(count),deployments) ||
      (pending && !deployments.length)) return;
  const intents = await verifiedIntents(cloud,metadata,plan,count,pending);
  if (intents) return {plan,intents,deployments};
}
