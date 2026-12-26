// Evidence for one deployment in a PR's own stage. The journal binds the
// controller's bytes to the first version without storing the bytes or URL.
import { isDeepStrictEqual, types } from "node:util";
import { previewEnvironmentSecretId } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { sha256Hex } from "../../../packages/workspace-cloud-run/src/sha256.mjs";
import { exactApprovalRow } from "./approval-record.mjs";
import { buildRecordScope, decimalPattern } from "./build-record.mjs";
import {
  deploymentBindingSchema, readDeploymentBinding, unusedDeploymentBinding, writeDeploymentBinding,
} from "./deployment-binding-journal.mjs";
import {
  copyDataFields, distinctAccessTokens, evidenceDigest, hasExactKeys, hexDigestPattern, isObject, isPlainData,
  observedNanoseconds,
} from "./inventory-evidence.mjs";
import { claimKeys, requestableRef } from "./inventory-scope.mjs";
import { approvedRollout } from "./queue-retirement-inventory.mjs";
import { isGitHubIdString, shaPattern } from "./target.mjs";

const inspect = ["desired","bindings","deploymentOrigin","claim","approvalGeneration",
  "sandboxAccessToken","bindingJournalToken","request","owned","stillCurrent"];
const create = [...inspect,"versionAccessToken","authorize"];

// An application's checked bindings in canonical shape, as one independent
// copy, or `undefined`: the exact approval on its own branch and head, the
// rollout `approvedRollout` rebuilds from it, the PR's own database secret on
// the approved Neon project and branch with a lowercase hex writer endpoint,
// and the lowercase hex digest of the frontend's callback origin.
export function applicationBindings(scope, value) {
  if (!scope || types.isProxy(value) || !isPlainData(value)) return;
  const fields = copyDataFields(value, ["approval","rollout","database","callback"]);
  if (!fields) return;
  const desired = scope.canonical;
  const { approval, rollout, database, callback } = structuredClone(fields);
  if (!exactApprovalRow(approval) || !requestableRef(approval.head_ref) ||
      approval.head_ref !== desired.branch.head_ref || approval.head_sha !== desired.version.head_sha ||
      approval.pr_number !== scope.prNumber || approval.repository_id !== scope.repositoryId ||
      !hasExactKeys(callback, ["originDigest"]) || !hexDigestPattern.test(callback.originDigest) ||
      !hasExactKeys(database, ["secretId","version","endpoint","neonProjectId","neonBranchId"]) ||
      database.secretId !== previewEnvironmentSecretId(scope.environmentId, "database") ||
      typeof database.version !== "string" || !decimalPattern.test(database.version) ||
      !hexDigestPattern.test(database.endpoint) ||
      database.neonProjectId !== approval.neon_project_id || database.neonBranchId !== approval.neon_branch_id ||
      !isObject(rollout) || typeof rollout.build_generation !== "string" ||
      !decimalPattern.test(rollout.build_generation) ||
      !isDeepStrictEqual(rollout, approvedRollout(desired, {generation:rollout.build_generation}, approval, rollout.image_digest))) return;
  return { approval, rollout, database, callback };
}

// The caller supplies the approved rollout, never a secret name or payload.
// Take an independent snapshot before yielding to the caller or any provider.
export function deploymentBindingSource(input, writing) {
  const copy = !types.isProxy(input) && copyDataFields(input, writing ? create : inspect);
  if (!copy || !isPlainData(copy.desired) || !isPlainData(copy.claim)) return;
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
  const bindings = applicationBindings(scope, copy.bindings);
  if (!bindings || !claim || !Object.values(claim).every(value => typeof value === "string")) return;
  const desired = scope.canonical;
  const { approval } = bindings;
  if (claim.environment_id !== scope.environmentId || claim.head_sha !== approval.head_sha ||
      claim.repository_id !== scope.repositoryId || claim.pr_number !== scope.prNumber ||
      !isGitHubIdString(claim.workflow_id) || !isGitHubIdString(claim.run_id) ||
      claim.run_attempt !== "1" || !shaPattern.test(claim.workflow_sha)) return;
  return { ...copy, desired, bindings, claim };
}

// The record fields, in canonical order, of one binding: the application's
// bindings, then the claim and generations that installed it.
const bindingSubject = ({ approval, rollout, database, callback }, claim, approvalGeneration, secretGeneration,
  bindingDigest) => Object.freeze({
  schema:deploymentBindingSchema, repository_id:approval.repository_id, pr_number:approval.pr_number,
  environment_id:claim.environment_id, head_sha:approval.head_sha, head_ref:approval.head_ref,
  vercel_deployment_id:approval.vercel_deployment_id, neon_project_id:approval.neon_project_id,
  neon_branch_id:approval.neon_branch_id, writer_endpoint:database.endpoint,
  callback_origin_digest:callback.originDigest, image_digest:rollout.image_digest,
  approval_generation:approvalGeneration, build_generation:rollout.build_generation,
  ...(secretGeneration === undefined ? {} : {secret_generation:secretGeneration}),
  binding_digest:bindingDigest, workflow_id:claim.workflow_id, workflow_sha:claim.workflow_sha,
  run_id:claim.run_id, run_attempt:claim.run_attempt,
});

const subject = ({ bindings, claim, approvalGeneration }, secret, record) =>
  bindingSubject(bindings, claim, approvalGeneration, secret?.generation, sha256Hex(record));

// The journal of one binding `identity` names: its two phases, the
// confirmation that links them, their chronology around the version and the
// container `secret`, and the pair read that checks all of it.
function bindingPair({ desired, bindingJournalToken, request }, identity, secret) {
  const storage = {desired, accessToken:bindingJournalToken, request};
  const first = {...storage,phase:"intent"};
  const last = {...storage,phase:"confirmed"};
  const confirmation = (intent,version,observed_at) => ({
    ...identity,phase:"confirmed",observed_at,intent_generation:intent.generation,
    intent_digest:evidenceDigest(intent.entry),version_digest:evidenceDigest(version),
  });
  const chronological = (intent,version,at) =>
    observedNanoseconds(secret.createTime) <= observedNanoseconds(intent.entry.observed_at) &&
    observedNanoseconds(intent.entry.observed_at) <= observedNanoseconds(intent.createdAt) &&
    observedNanoseconds(intent.createdAt) <= observedNanoseconds(version.createTime) &&
    observedNanoseconds(version.createTime) <= observedNanoseconds(at);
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
  return {first,last,confirmation,chronological,pair};
}

/**
 * The installed binding of `bindings`, read back without its runtime record:
 * once the deployment's URL is gone the binding digest cannot be rederived.
 * The claim, approval generation, secret generation and binding digest come
 * from the stored `intent` alone; every other field must match `bindings`,
 * and `pair` requires the confirmation to repeat them all. `secret` is the
 * container's verified `{ createTime, etag }`. Synchronous.
 * @param {{ desired: object, bindings: object, bindingJournalToken: string, request: Function }} source
 * @param {{ entry: Record<string, string> }} intent a record `readDeploymentBinding` returned
 * @param {{ createTime: string, etag: string }} secret
 */
export function installedDeploymentBinding(source, intent, secret) {
  const entry = intent.entry;
  const identity = bindingSubject(source.bindings, entry, entry.approval_generation, entry.secret_generation,
    entry.binding_digest);
  const {pair} = bindingPair(source, identity, {...secret, generation:entry.secret_generation});
  return {identity, pair};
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
  const {first,last,confirmation,chronological,pair} = bindingPair(source, identity, secret);
  const {unused} = unstartedDeploymentBinding(source,record);
  const pending = async intent => await unusedDeploymentBinding(last) && isDeepStrictEqual(intent,await readDeploymentBinding(first));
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
  const finish = async (intent,version,authorize) => {
    if (!await pending(intent)) return;
    const at = new Date().toISOString();
    if (!chronological(intent,version,at)) return;
    return save(last,confirmation(intent,version,at),async () =>
      isDeepStrictEqual(intent,await readDeploymentBinding(first)) && await authorize());
  };
  return {identity,unused,pending,begin,finish,pair};
}
