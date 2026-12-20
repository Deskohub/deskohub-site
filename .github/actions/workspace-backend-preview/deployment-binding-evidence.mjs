// Evidence for one deployment in a PR's own stage. The journal binds the
// controller's bytes to the first version without storing the bytes or URL.
import { isDeepStrictEqual, types } from "node:util";
import { sha256Hex } from "../../../packages/workspace-cloud-run/src/sha256.mjs";
import { exactApprovalRow } from "./approval-record.mjs";
import { buildRecordScope, decimalPattern } from "./build-record.mjs";
import {
  deploymentBindingSchema, readDeploymentBinding, unusedDeploymentBinding, writeDeploymentBinding,
} from "./deployment-binding-journal.mjs";
import {
  copyDataFields, distinctAccessTokens, evidenceDigest, hasExactKeys, isPlainData, observedNanoseconds,
} from "./inventory-evidence.mjs";
import { claimKeys, requestableRef } from "./inventory-scope.mjs";
import { approvedRollout } from "./queue-retirement-inventory.mjs";
import { isGitHubIdString, shaPattern } from "./target.mjs";

const inspect = ["desired","bindings","deploymentOrigin","claim","approvalGeneration",
  "sandboxAccessToken","bindingJournalToken","request","owned","stillCurrent"];
const create = [...inspect,"versionAccessToken","authorize"];

// The caller supplies the approved rollout, never a secret name or payload.
// Take an independent snapshot before yielding to the caller or any provider.
export function deploymentBindingSource(input, writing) {
  const copy = !types.isProxy(input) && copyDataFields(input, writing ? create : inspect);
  if (!copy || !isPlainData(copy.desired) || !isPlainData(copy.claim) || !isPlainData(copy.bindings)) return;
  const { sandboxAccessToken, bindingJournalToken, versionAccessToken, deploymentOrigin, approvalGeneration } = copy;
  const tokens = [sandboxAccessToken, bindingJournalToken];
  if (writing) {
    if (typeof copy.authorize !== "function") return;
    tokens.push(versionAccessToken);
  }
  if (!distinctAccessTokens(tokens) || typeof copy.request !== "function" || typeof copy.owned !== "function" ||
      typeof copy.stillCurrent !== "function" || typeof deploymentOrigin !== "string" ||
      typeof approvalGeneration !== "string" || !decimalPattern.test(approvalGeneration)) return;
  const scope = buildRecordScope(copy.desired);
  const claim = copyDataFields(copy.claim, claimKeys);
  const bindings = copyDataFields(copy.bindings, ["approval","rollout","database","callback"]);
  if (!scope || !bindings || !claim || !Object.values(claim).every(value => typeof value === "string")) return;
  const desired = scope.canonical;
  const { approval, rollout, database, callback } = structuredClone(bindings);
  if (!exactApprovalRow(approval) || !requestableRef(approval.head_ref) ||
      approval.head_ref !== desired.branch.head_ref || approval.head_sha !== desired.version.head_sha ||
      approval.pr_number !== scope.prNumber || approval.repository_id !== scope.repositoryId ||
      claim.environment_id !== scope.environmentId || claim.head_sha !== approval.head_sha ||
      claim.repository_id !== scope.repositoryId || claim.pr_number !== scope.prNumber ||
      !isGitHubIdString(claim.workflow_id) || !isGitHubIdString(claim.run_id) ||
      claim.run_attempt !== "1" || !shaPattern.test(claim.workflow_sha) ||
      !hasExactKeys(callback, ["originDigest"]) ||
      !hasExactKeys(database, ["secretId","version","endpoint","neonProjectId","neonBranchId"]) ||
      !isDeepStrictEqual(rollout, approvedRollout(desired, {generation:rollout.build_generation}, approval, rollout.image_digest))) return;
  return { ...copy, desired, bindings:{approval, rollout, database, callback}, claim };
}

function subject({ bindings, claim, approvalGeneration }, secret, record) {
  const { approval, rollout, database } = bindings;
  return Object.freeze({
    schema:deploymentBindingSchema, repository_id:approval.repository_id, pr_number:approval.pr_number,
    environment_id:claim.environment_id, head_sha:approval.head_sha, head_ref:approval.head_ref,
    vercel_deployment_id:approval.vercel_deployment_id, neon_project_id:approval.neon_project_id,
    neon_branch_id:approval.neon_branch_id, writer_endpoint:database.endpoint, image_digest:rollout.image_digest,
    approval_generation:approvalGeneration, build_generation:rollout.build_generation,
    ...(secret ? {secret_generation:secret.generation} : {}),
    binding_digest:sha256Hex(record), workflow_id:claim.workflow_id, workflow_sha:claim.workflow_sha,
    run_id:claim.run_id, run_attempt:claim.run_attempt,
  });
}

// Creation has no secret generation yet. It can only check for unused
// journal keys. A version write always requires a concrete, pinned secret.
export function unstartedDeploymentBinding(source, record) {
  const identity = subject(source, undefined, record);
  const scope = {desired:source.desired, accessToken:source.bindingJournalToken, request:source.request};
  const unused = async () => await unusedDeploymentBinding({...scope,phase:"intent"}) &&
    await unusedDeploymentBinding({...scope,phase:"confirmed"});
  return {identity, unused};
}

export function deploymentBindingEvidence(source, secret, record) {
  const identity = subject(source, secret, record);
  const storage = {desired:source.desired, accessToken:source.bindingJournalToken, request:source.request};
  const first = {...storage,phase:"intent"};
  const last = {...storage,phase:"confirmed"};
  const {unused} = unstartedDeploymentBinding(source,record);
  const pending = async intent => await unusedDeploymentBinding(last) && isDeepStrictEqual(intent,await readDeploymentBinding(first));
  const confirmation = (intent,version,observed_at) => ({
    ...identity,phase:"confirmed",observed_at,intent_generation:intent.generation,
    intent_digest:evidenceDigest(intent.entry),version_digest:evidenceDigest(version),
  });
  const save = async (target,entry,authorize) => {
    const written = await writeDeploymentBinding({...target,entry,authorize});
    if (written.state !== "created") return;
    const stored = await readDeploymentBinding(target);
    if (stored?.generation === written.generation && isDeepStrictEqual(stored.entry,entry) &&
        observedNanoseconds(stored.createdAt) >= observedNanoseconds(entry.observed_at)) return stored;
  };
  const begin = async (authorize) => {
    if (!await unused()) return;
    const entry = {...identity,phase:"intent",observed_at:new Date().toISOString()};
    return save(first,entry,async () => await unusedDeploymentBinding(last) && await authorize());
  };
  const chronological = (intent,version,at) =>
    observedNanoseconds(secret.createTime) <= observedNanoseconds(intent.entry.observed_at) &&
    observedNanoseconds(intent.entry.observed_at) <= observedNanoseconds(intent.createdAt) &&
    observedNanoseconds(intent.createdAt) <= observedNanoseconds(version.createTime) &&
    observedNanoseconds(version.createTime) <= observedNanoseconds(at);
  const finish = async (intent,version,authorize) => {
    if (!await pending(intent)) return;
    const at = new Date().toISOString();
    if (!chronological(intent,version,at)) return;
    return save(last,confirmation(intent,version,at),async () =>
      isDeepStrictEqual(intent,await readDeploymentBinding(first)) && await authorize());
  };
  const pair = async (version,expected) => {
    const intent = await readDeploymentBinding(first);
    const completion = await readDeploymentBinding(last);
    if (!intent || !completion ||
        !isDeepStrictEqual(intent.entry,{...identity,phase:"intent",observed_at:intent.entry.observed_at}) ||
        !isDeepStrictEqual(completion.entry,confirmation(intent,version,completion.entry.observed_at)) ||
        !chronological(intent,version,completion.entry.observed_at) ||
        observedNanoseconds(completion.createdAt) < observedNanoseconds(completion.entry.observed_at)) return;
    const result = {intent,completion};
    if (!expected || isDeepStrictEqual(result,expected)) return result;
  };
  return {identity,unused,pending,begin,finish,pair};
}
