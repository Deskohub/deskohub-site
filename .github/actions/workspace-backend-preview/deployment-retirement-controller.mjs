// Offline controller. The app supplies read-only metadata. A separate
// explicitly scoped credential can reach a single immutable deployment ID
// only after cloud removal, an independent stop check and a durable intent.
import { isDeepStrictEqual } from "node:util";
import { readClosedDeploymentInventory, readUpdatedDeploymentInventory } from "./closed-deployment-inventory.mjs";
import { deploymentMetadataToken } from "./closed-vercel.mjs";
import { separateRetirementAccess } from "./delivery-controller.mjs";
import { sampleClosedDrain } from "./closure-controller.mjs";
import {
  deploymentIntent, deploymentJournal, deploymentPlan, deploymentProgress,
} from "./deployment-retirement-history.mjs";
import {
  readDeploymentPlan, readDeploymentRemoval, writeDeploymentPlan, writeDeploymentRemoval,
} from "./deployment-retirement-journal.mjs";
import { accessTokenPattern, evidenceDigest, parseJson, readBounded, unknown } from "./inventory-evidence.mjs";
import { copyRegistryDispatch, verifiedCloudRemoval } from "./registry-retirement-controller.mjs";
import { deploymentPattern, teamId } from "./target.mjs";

const unverified = () => unknown("deployment-retirement-unverified");
const validToken = (token) => typeof token === "string" && accessTokenPattern.test(token);
export const copyDeploymentDispatch = (input) => ({
  ...copyRegistryDispatch(input), deploymentJournalAccessToken: input.deploymentJournalAccessToken,
  verifyFrontendUnused: input.verifyFrontendUnused,
});

const copyRemoval = (input) => ({
  ...copyDeploymentDispatch(input), vercelRemovalAccessToken: input.vercelRemovalAccessToken,
  authorizeDeploymentRemoval: input.authorizeDeploymentRemoval,
});

const permissionFor = ({scope,snapshot,progress}, {deployments, plan}) => Object.freeze({
  ...scope.stopTarget, closed_at: snapshot.closure.closed_at, merged: snapshot.closure.merged,
  cloud_generation: progress.previous.generation, cloud_digest: progress.previous.digest,
  inventory_digest: evidenceDigest(plan?.entry.deployments ?? deployments),
  target_id: deployments[0]?.id ?? null, target_head: deployments[0]?.head ?? null,
});

const unused = async ({verifyFrontendUnused}, permission) => await verifyFrontendUnused(permission) === true;
const allowed = async ({authorizeDeploymentRemoval}, permission) => await authorizeDeploymentRemoval(permission) === true;

const sameCloud = async (before) => {
  const {context,snapshot,progress,queues} = before;
  if (!isDeepStrictEqual(snapshot, await sampleClosedDrain(context))) return false;
  const fresh = await verifiedCloudRemoval(context,snapshot);
  return !!fresh && isDeepStrictEqual(fresh.progress,progress) && isDeepStrictEqual(fresh.queues,queues);
};

async function readProgress(cloud, metadata, pending) {
  const { publication } = cloud.scope;
  const current = publication
    ? await readUpdatedDeploymentInventory(metadata, publication.history)
    : await readClosedDeploymentInventory(metadata);
  if (!current) return;
  return deploymentProgress(cloud,metadata,current.deployments,pending);
}

async function current({ cloud,metadata,progress,permission }, pending) {
  const {context,scope} = cloud;
  if (!await allowed(context,permission) || !await sameCloud(cloud)) return false;
  const fresh = await readProgress(cloud,metadata,pending);
  if (!isDeepStrictEqual(progress,fresh) || !await allowed(context,permission) ||
      !await unused(context,permission)) return false;
  // Check again after the final decision. A deployment can appear or
  // the database can disappear while a reviewer is answering.
  return await sameCloud(cloud) && isDeepStrictEqual(progress, await readProgress(cloud,metadata,pending)) &&
    await scope.stillCurrent();
}

async function sealInventory(before) {
  const {cloud,progress,metadata} = before;
  const entry = deploymentPlan(cloud,progress.deployments);
  const source = deploymentJournal(cloud);
  const result = await writeDeploymentPlan({...source,entry,authorize:()=>current(before)});
  if (result.state !== "created") return;
  const plan = await readDeploymentPlan(source);
  if (plan?.generation !== result.generation || !isDeepStrictEqual(plan.entry,entry)) return;
  const sealed = {...progress,plan};
  if (isDeepStrictEqual(sealed,await readProgress(cloud,metadata))) return {...before,progress:sealed};
}

async function intentFor(before, id) {
  const {cloud,progress} = before;
  const source = {...deploymentJournal(cloud),deploymentId:id};
  const entry = deploymentIntent(cloud,progress.plan,id);
  const result = await writeDeploymentRemoval({...source,entry,authorize:()=>current(before)});
  if (result.state !== "created") return;
  const stored = await readDeploymentRemoval(source);
  if (stored?.generation === result.generation && isDeepStrictEqual(stored.entry,entry) &&
      await current(before,stored)) return stored;
}

// Do not follow a hostname, URL, alias or team supplied in provider data.
// A lost or ambiguous response consumes this invocation's only attempt.
async function removeDeployment({request,vercelRemovalAccessToken}, id) {
  if (!deploymentPattern.test(id)) return false;
  const url = new URL("/v13/deployments/"+id,"https://api.vercel.com");
  url.searchParams.set("teamId",teamId);
  const signal = AbortSignal.timeout(15_000);
  const response = await request(url.href,{
    method:"DELETE", headers:{ Authorization:"Bearer "+vercelRemovalAccessToken },
    signal, redirect:"error",
  });
  if (!(response instanceof Response) || response.redirected || response.status !== 200 ||
      (response.url && response.url !== url.href)) {
    await response?.body?.cancel?.().catch(()=>{});
    return false;
  }
  const bytes = await readBounded(response,1024,"deployment-delete-unconfirmed",signal);
  return isDeepStrictEqual(parseJson(bytes,"deployment-delete-unconfirmed"),{state:"DELETED",uid:id});
}

async function removeNext(before) {
  const {cloud,metadata,progress} = before;
  const [target,...deployments] = progress.deployments;
  const intent = await intentFor(before,target.id);
  if (!intent || !await removeDeployment(cloud.context,target.id)) return;
  const after = {...progress,deployments,intents:[...progress.intents,intent]};
  if (isDeepStrictEqual(after,await readProgress(cloud,metadata)) &&
      await sameCloud(cloud) && await unused(cloud.context,before.permission) &&
      await cloud.scope.stillCurrent()) {
    return {state:"deployment-removed",deployment_id:target.id};
  }
}

async function completed({cloud,metadata,progress,permission}) {
  if (progress.plan && !progress.deployments.length &&
      await sameCloud(cloud) && isDeepStrictEqual(progress,await readProgress(cloud,metadata)) &&
      await unused(cloud.context,permission) && await cloud.scope.stillCurrent()) {
    const {merged,database} = cloud.snapshot.closure;
    return {state:"deployments-removed",merged,database};
  }
}

async function inspect(context, snapshot) {
  if (typeof context.verifyFrontendUnused !== "function") return;
  const cloud = await verifiedCloudRemoval(context,snapshot);
  if (!cloud) return;
  return inspectDeploymentProgress(cloud);
}

export function separateDeploymentAccess(context, ...additional) {
  const removal = context.vercelRemovalAccessToken === undefined ? [] : [context.vercelRemovalAccessToken];
  return separateRetirementAccess(context, context.deploymentJournalAccessToken, ...removal, ...additional);
}

export async function inspectDeploymentProgress(cloud) {
  const { context } = cloud;
  const accessToken = await deploymentMetadataToken(context.credentials,context.request);
  if (!separateDeploymentAccess(context, accessToken)) return;
  const {scope} = cloud;
  const metadata = { desired:scope.reader.desired, approval:scope.approval, accessToken, request:context.request };
  const progress = await readProgress(cloud,metadata);
  if (!progress) return;
  const permission = permissionFor(cloud,progress);
  if (await unused(context,permission) && await scope.stillCurrent()) return {cloud,metadata,progress,permission};
}

async function retire(before) {
  const {context} = before.cloud;
  if (!validToken(context.vercelRemovalAccessToken) || typeof context.authorizeDeploymentRemoval !== "function" ||
      !await allowed(context,before.permission)) return;
  const sealed = before.progress.plan ? before : await sealInventory(before);
  if (!sealed) return;
  return sealed.progress.deployments.length ? removeNext(sealed) : completed(sealed);
}

async function dispatch(input, write) {
  try {
    const context = write ? copyRemoval(input) : copyDeploymentDispatch(input);
    if (!separateDeploymentAccess(context)) return unverified();
    const snapshot = await sampleClosedDrain(context);
    if (snapshot.state !== "planned") return snapshot;
    const before = await inspect(context,snapshot);
    if (before) {
      const result = await (write ? retire(before) : completed(before));
      if (result) return result;
    }
    const after = await sampleClosedDrain(context);
    if (after.state === "alert") return after;
  } catch {
    return unverified();
  }
  return unverified();
}

export const retireNextPreviewDeployment = (input) => dispatch(input,true);
export const verifyPreviewDeploymentsRemoved = (input) => dispatch(input,false);
