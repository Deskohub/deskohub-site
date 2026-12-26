// An unmounted operation inside an already owned Alchemy stage lease. The
// protected caller rechecks its review, PR demand, branch lease, current
// approval, build and deployment for this exact subject. The stage must
// have an ungranted container throughout. No version payload is read back.
import { isDeepStrictEqual } from "node:util";
import { deploymentBindingSource, deploymentBindingEvidence } from "../../../../.github/actions/workspace-backend-preview/deployment-binding-evidence.mjs";
import { heldPreviewDeploymentSecret } from "../../../../.github/actions/workspace-backend-preview/environment-secret.mjs";
import { observedNanoseconds, unknown } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { updatedRuntimeRecord } from "./preview-runtime-record.ts";
import {
  readPreviewDeploymentVersion, unusedPreviewDeploymentVersion, writePreviewDeploymentVersion,
} from "./preview-deployment-version.ts";

const blocked = () => unknown("deployment-binding-unverified");

async function installation(source,record) {
  const { desired, bindings, request, sandboxAccessToken:accessToken, owned, stillCurrent, authorize } = source;
  const container = { desired, deploymentId:bindings.approval.vercel_deployment_id, phase:"empty", accessToken, request };
  const target = {record,accessToken,request};
  if (await owned() !== true) return;
  const secret = await heldPreviewDeploymentSecret(container);
  if (!secret) return;
  observedNanoseconds(secret.createTime);
  const proof = deploymentBindingEvidence(source,secret,record);
  const held = async () => await owned() === true && await stillCurrent(proof.identity) === true &&
    isDeepStrictEqual(secret,await heldPreviewDeploymentSecret(container)) && await owned() === true;
  const same = async version => version
    ? isDeepStrictEqual(version,await readPreviewDeploymentVersion(target))
    : unusedPreviewDeploymentVersion(target);
  const permit = async (operation,check,version) => {
    if (!await held() || !await same(version) || !await check()) return false;
    const permission = Object.freeze({...proof.identity,operation});
    return await authorize(permission) === true && await held() && await check() &&
      await same(version) && await stillCurrent(proof.identity) === true && await owned() === true;
  };
  const install = async () => {
    if (!await held() || !await unusedPreviewDeploymentVersion(target)) return;
    const intent = await proof.begin(() => permit("intent",proof.unused));
    if (!intent) return;
    const pending = () => proof.pending(intent);
    const version = await writePreviewDeploymentVersion({
      ...target,versionAccessToken:source.versionAccessToken,authorize:()=>permit("version",pending),
    });
    if (!version) return;
    const completion = await proof.finish(intent,version,()=>permit("confirmed",pending,version));
    if (completion) return {version,expected:{intent,completion}};
  };
  const confirm = async ({version,expected}) => {
    if (!version || !await held()) return;
    const observed = await proof.pair(version,expected);
    if (!observed || !await same(version) || !await held() ||
        !await proof.pair(version,observed) || !await same(version) || !await held()) return;
    return {state:"binding-confirmed",version:version.version,binding_digest:proof.identity.binding_digest};
  };
  return {install,confirm,inspect:async () => ({version:await readPreviewDeploymentVersion(target)})};
}

async function run(input,writing) {
  const source = deploymentBindingSource(input,writing);
  if (!source) return blocked();
  const record = await updatedRuntimeRecord(source.bindings,source.deploymentOrigin);
  if (!record) return blocked();
  try {
    const operation = await installation(source,record);
    if (!operation) return blocked();
    const result = await (writing ? operation.install() : operation.inspect());
    if (result) return await operation.confirm(result) ?? blocked();
    return blocked();
  } finally {
    record.fill(0);
  }
}

export const installPreviewBinding = input => run(input,true).catch(blocked);
export const verifyInstalledPreviewBinding = input => run(input,false).catch(blocked);
