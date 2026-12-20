// Offline controller step. The calling lifecycle pins the complete stage,
// current request and approval before allowing even one version attempt.
import { isDeepStrictEqual, types } from "node:util";
import { ownDataFields } from "@deskohub/workspace-cloud-run/data-fields";
import { previewRecordPlan } from "@deskohub/workspace-cloud-run/preview-environment";
import * as Redacted from "effect/Redacted";
import { deploymentBindingSource, deploymentBindingEvidence } from "../../../../.github/actions/workspace-backend-preview/deployment-binding-evidence.mjs";
import { readDeploymentBinding } from "../../../../.github/actions/workspace-backend-preview/deployment-binding-journal.mjs";
import { requireSameLease } from "../../../../.github/actions/workspace-backend-preview/preview-state.mjs";
import { heldPreviewRecordStage, readPreviewRecordStage, readRecordsDuringEnvironmentApply } from "../../../../.github/actions/workspace-backend-preview/deployment-stage.mjs";
import { verifyOriginalDeploymentContainer } from "../../../../.github/actions/workspace-backend-preview/environment-secret.mjs";
import { copyDataFields, distinctAccessTokens, isPlainData, unknown } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { installPreviewBinding } from "./install-preview-binding.mjs";
import { readPreviewDeploymentVersion } from "./preview-deployment-version.ts";
import { withPreviewRecordLease } from "./preview-record-deploy.ts";
import { updatedRuntimeRecord } from "./preview-runtime-record.ts";

const blocked = () => unknown("deployment-binding-unverified");
const inspectFields = ["installation", "deployments", "stage"];
const installFields = [...inspectFields, "stateAccessToken"];

export function previewInstallationScope(input, write) {
  const values = !types.isProxy(input) && copyDataFields(input, write ? installFields : inspectFields);
  if (!values || !isPlainData(values.stage) || !isPlainData(values.deployments) ||
      types.isProxy(values.installation)) return;
  const installation = ownDataFields(values.installation);
  if (!installation || Object.hasOwn(installation, "owned")) return;
  // Ownership is supplied only by the lease holder below. No authority
  // is passed through from the original arguments.
  const source = deploymentBindingSource({ ...installation, owned: async () => false }, write);
  if (!source) return;
  const { desired, request, bindings, sandboxAccessToken: accessToken } = source;
  const prNumber = Number(bindings.approval.pr_number);
  const deployments = structuredClone(values.deployments);
  const plan = previewRecordPlan(prNumber, deployments);
  const last = plan.records.at(-1);
  if (!last || last.deploymentId !== bindings.approval.vercel_deployment_id ||
      (write && last.phase !== "empty")) return;
  const { stateAccessToken } = values;
  if (write && (!Redacted.isRedacted(stateAccessToken) ||
      !distinctAccessTokens([Redacted.value(stateAccessToken), accessToken,
        source.bindingJournalToken, source.versionAccessToken]))) return;
  const stage = structuredClone(values.stage);
  const reader = { desired, request, deployments, accessToken };
  const same = async read => isDeepStrictEqual(stage, await read(reader));
  return { source, reader, stage, same, stateAccessToken, prNumber, deploymentId: last.deploymentId };
}

// Adding readers legitimately changes the live Alchemy row's downstream
// IDs. Match its original generation from the intent to the same live
// container, then verify every journal field, the version and the receipt.
export async function confirmedRecordVersion({ source, reader, stage, same, deploymentId }) {
  const { desired, request, accessToken } = reader;
  const { bindingJournalToken, bindings, deploymentOrigin, stillCurrent } = source;
  const record = await updatedRuntimeRecord(bindings, deploymentOrigin);
  if (!record) return;
  try {
    if (!await same(readPreviewRecordStage)) return;
    const intent = await readDeploymentBinding({
      desired, request, accessToken: bindingJournalToken, phase: "intent",
    });
    const generation = intent?.entry.secret_generation;
    const current = stage.records.at(-1);
    if (!generation || current?.deploymentId !== deploymentId ||
        (current.phase === "empty" && current.secret.generation !== generation)) return;
    const { createTime, etag } = current.secret;
    const original = () => verifyOriginalDeploymentContainer({
      desired, deploymentId, generation, createTime, etag, accessToken, request,
    });
    if (!await original()) return;
    const proof = deploymentBindingEvidence(source, { generation, createTime, etag }, record);
    const read = () => readPreviewDeploymentVersion({record, accessToken, request});
    const version = await read();
    if (!version) return;
    const pair = await proof.pair(version);
    if (!pair || !isDeepStrictEqual(pair.intent, intent) ||
        await stillCurrent(proof.identity) !== true ||
        !await original() || !isDeepStrictEqual(await read(), version) ||
        !await proof.pair(version, pair) || !await same(readPreviewRecordStage)) return;
    return { state: "binding-confirmed", version: version.version, binding_digest: proof.identity.binding_digest };
  } finally {
    record.fill(0);
  }
}

export async function verifyPreviewRecordVersion(input) {
  try {
    const scope = previewInstallationScope(input, false);
    if (scope) return await confirmedRecordVersion(scope) ?? blocked();
  } catch {
    return blocked();
  }
  return blocked();
}

// This entry point only reads. The environment store confirms ownership of
// the executing apply. Pin its holder here too, across both inventory
// passes and the intervening journal and version reads. Never treat a
// record-stack lease as a substitute for an environment lease.
export async function verifyRecordDuringEnvironmentApply(input) {
  try {
    const data = !types.isProxy(input) && copyDataFields(input,[...inspectFields,"owned"]);
    if (!data || typeof data.owned !== "function") return blocked();
    const {owned,...options} = data;
    const scope = previewInstallationScope(options,false);
    if (!scope || scope.reader.deployments.at(-1).phase === "empty" || await owned() !== true) return blocked();
    const { reader, stage } = scope;
    const held = await requireSameLease({
      accessToken:reader.accessToken,request:reader.request,state:reader.desired.resources.state,
    });
    const same = async () => {
      await held();
      if (await owned() !== true || !isDeepStrictEqual(stage,await readRecordsDuringEnvironmentApply(reader))) return false;
      await held();
      return await owned() === true;
    };
    return await confirmedRecordVersion({...scope,same}) ?? blocked();
  } catch {
    return blocked();
  }
}

export async function installPreviewRecordVersion(input) {
  try {
    const scope = previewInstallationScope(input, true);
    if (!scope || !await scope.same(readPreviewRecordStage)) return blocked();
    const { source, reader, stage, same, stateAccessToken, prNumber } = scope;
    const installed = await withPreviewRecordLease({
      prNumber, deployments: reader.deployments, generations: stage.generations,
      stateAccessToken, request: reader.request,
    }, async owned => {
      if (!await same(heldPreviewRecordStage)) return;
      return installPreviewBinding({
        ...source, owned,
        stillCurrent: async identity => await source.stillCurrent(identity) === true &&
          await owned() && await same(heldPreviewRecordStage) && await owned(),
      });
    });
    if (installed?.state !== "binding-confirmed" || !isDeepStrictEqual(installed, await confirmedRecordVersion(scope))) return blocked();
    return installed;
  } catch {
    return blocked();
  }
}
