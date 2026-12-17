// Final evidence is read without a write credential. A retained release
// identifies a closed PR for this scan only. It never approves a build,
// supplies an Alchemy target or restores a removed entry to the ledger.
import { isDeepStrictEqual } from "node:util";
import { requireTrustedContext } from "../workspace-e2e-flows/preview-request.mjs";
import { approvalKeys, exactApprovalRow, readPreviewApprovalRecord } from "./approval-record.mjs";
import { verifyBuildAuthority } from "./build-authority.mjs";
import { readBuildRecord } from "./build-record.mjs";
import { observePreviewClosure, observeReleasedClosure } from "./closure-inventory.mjs";
import { resolveClosureTarget } from "./closure-target.mjs";
import { createLeaseReader } from "./coordinator-reader.mjs";
import { publishedScope } from "./completed-rollout.mjs";
import { readRetirementHistory } from "./delivery-controller.mjs";
import { inspectDeploymentProgress } from "./deployment-retirement-controller.mjs";
import { evidenceDigest } from "./inventory-evidence.mjs";
import { readClosedPreviewPr } from "./preview-pr.mjs";
import { currentBuildApproval } from "./provider-inventory.mjs";
import { verifyRemovedAssets } from "./registry-retirement-controller.mjs";
import { projectId, teamId } from "./target.mjs";

const archivedApproval = (entry) =>
  exactApprovalRow(Object.fromEntries(approvalKeys.map((key) => [key, entry[key]])));

async function identify(context, released) {
  const { env, request, credentials, workflowId, connectCoordinator, approvalAccessToken, neonProjectId } = context;
  requireTrustedContext(env);
  const record = await readPreviewApprovalRecord({ request, accessToken: approvalAccessToken });
  if (!record) return;
  const prior = released && archivedApproval(released.entry);
  if (released && (!prior || record.generation === released.entry.approval_generation)) return;
  const binding = prior ? {generation:released.entry.approval_generation, approvals:[prior]} : record;
  const desired = resolveClosureTarget({ record:binding, prNumber:env.PR_NUMBER, headSha:env.HEAD_SHA, neonProjectId });
  if (!desired) return;
  const approval = currentBuildApproval(binding.approvals,desired);
  const githubToken = credentials.GH_TOKEN;
  const readLease = createLeaseReader(connectCoordinator);
  const authority = () => verifyBuildAuthority({env,desired,workflowId,githubToken,request,readLease});
  const claim = await authority();
  if (!claim || !approval) return;
  const readPr = () => readClosedPreviewPr({desired,githubToken,request});
  const closed = await readPr();
  if (!closed || (prior && released.entry.closed_at !== closed.closed_at)) return;
  const options = {desired,expectedRecord:record,workflowId,githubToken,request,approvalAccessToken,
    sandboxAccessToken:context.sandboxAccessToken,neonProjectId,neonAccessToken:credentials.NEON_API_KEY,
    vercelCredentials: credentials};
  const scan = () => prior ? observeReleasedClosure(options,prior) : observePreviewClosure(options);
  const reader = {desired,request,accessToken:context.sandboxAccessToken};
  const stopTarget = Object.freeze({ environment_id:desired.environment_id,
    head_sha:desired.version.head_sha, deployment_id:approval.vercel_deployment_id });
  const {verifyPublishersStopped} = context;
  const stillCurrent = async () =>
    isDeepStrictEqual(closed,await readPr()) &&
    isDeepStrictEqual(record,await readPreviewApprovalRecord({request,accessToken:approvalAccessToken})) &&
    await verifyPublishersStopped(stopTarget) === true &&
    isDeepStrictEqual(claim,await authority());
  return {scan,claim,record,closed,scope:{reader,stopTarget,approval,stillCurrent}};
}

async function clearSettings({readBranchSettings}, {stopTarget,approval}) {
  const target = Object.freeze({...stopTarget, team_id:teamId, project_id:projectId, head_ref:approval.head_ref});
  const report = await readBranchSettings(target);
  // An external metadata-only inventory must positively attest that this
  // branch has no settings. Do not query or retain variable values.
  return isDeepStrictEqual(report, {
    team_id:teamId, project_id:projectId, head_ref:approval.head_ref, complete:true, entries:[],
  });
}

async function readSnapshot(context, target) {
  const {record,claim,closed,scope} = target;
  const build = await readBuildRecord({...scope.reader,workflowId:context.workflowId});
  if (!build || build.claim || !await scope.stillCurrent()) return;
  return {record,claim,build,closure:{...closed,database:"absent"}};
}

function decision(scope,snapshot,progress,queues,frontend,archive) {
  const {claim,build,closure} = snapshot;
  const {plan,intents} = frontend;
  const generation = archive?.approval_generation ?? snapshot.record.generation;
  // A later inspection can be a new main revision and another approved run.
  // Keep the original writer and the exact ledger it was permitted to replace.
  const owner = {
    generation, run:archive?.run_id ?? claim.run_id,
    revision:archive?.controller_sha ?? claim.workflow_sha, workflow:claim.workflow_id,
  };
  const cleanup = evidenceDigest({owner, approval:scope.approval, build, closure, queues,
    retirement:progress.completed, plan, intents,
    ...(scope.publication ? {publication:scope.publication.digest} : {})});
  return Object.freeze({...scope.stopTarget, ...closure, workflow_id:claim.workflow_id,
    approval_generation:generation, build_generation:build.generation, cloud_generation:progress.previous.generation,
    plan_generation:plan.generation, cleanup_digest:cleanup});
}

export async function inspectApprovalRelease(context,released) {
  const target = await identify(context,released);
  if (!target) return;
  const {scan} = target;
  const observed = await scan();
  if (observed.state === "alert") return observed;
  if (observed.state !== "observed") {
    if (observed.state === "wait" && observed.reason === "integration-cleanup" && await target.scope.stillCurrent()) {
      return observed;
    }
    return;
  }
  if (observed.database !== "absent" || observed.merged !== target.closed.merged) return;
  const sample = () => readSnapshot(context,target);
  const snapshot = await sample();
  if (!snapshot) return;
  const scope = await publishedScope(context,target.scope,snapshot.build);
  if (!scope || !await scope.stillCurrent()) return;
  const cloud = await readRetirementHistory(context,scope,snapshot);
  if (!cloud || !await verifyRemovedAssets(cloud,sample)) return;
  const frontend = await inspectDeploymentProgress(cloud);
  if (!frontend?.progress.plan || frontend.progress.deployments.length || !await clearSettings(context,scope)) return;
  const permission = decision(scope,snapshot,cloud.progress,cloud.queues,frontend.progress,released?.entry);
  const { verifyExternalCleanup } = context;
  if (await verifyExternalCleanup(permission) !== true) return;
  const after = await scan();
  if (after.state === "alert") return after;
  if (!isDeepStrictEqual(observed,after) || !await scope.stillCurrent()) return;
  const history = frontend.progress;
  const last = history.intents.at(-1) ?? history.plan;
  return {scope,snapshot,permission,completedAt:last.createdAt};
}
