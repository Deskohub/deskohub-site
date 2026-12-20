// A single fresh application of the PR's first foundation. The deployment,
// workflow and ledger revision are known only after its database is pinned.
import { isDeepStrictEqual, types } from "node:util";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { ownDataFields } from "@deskohub/workspace-cloud-run/data-fields";
import { previewAccountLogicalIds } from "@deskohub/workspace-cloud-run/preview-environment";
import {
  readPreviewRecordStage,
  readRecordsDuringEnvironmentApply,
} from "../../../../.github/actions/workspace-backend-preview/deployment-stage.mjs";
import {
  copyDataFields,
  distinctAccessTokens,
} from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { previewInitialServicesTarget } from "./preview-environment-target.ts";
import {
  verifyPreviewRecordVersion,
  verifyRecordDuringEnvironmentApply,
} from "./preview-record-installation.mjs";
import { provisionPreviewRecord, admitPreviewRecord } from "./provision-preview-record.mjs";

const fields = [
  "stateAccessToken",
  "versionAccessToken",
  "containerAccessToken",
  "grantAccessToken",
  "bindingJournalToken",
];

// Reject a second handoff, even for the same deployment. Capture all
// writers before reading the plan. No probe or worker sees a writer.
export function initialRecordAccess(input) {
  try {
    const data = !types.isProxy(input) && ownDataFields(input);
    if (
      !data ||
      Object.hasOwn(data, "acceptRuntimeBinding") ||
      typeof data.authorizeRecord !== "function" ||
      typeof data.sendFrontend !== "function" ||
      types.isProxy(data.recordAccess)
    )
      return;
    const tokens = copyDataFields(data.recordAccess, fields);
    if (!tokens) return;
    const {
      stateAccessToken,
      containerAccessToken,
      grantAccessToken,
      versionAccessToken,
      bindingJournalToken,
    } = tokens;
    const writers = [stateAccessToken, containerAccessToken, grantAccessToken];
    if (!writers.every(Redacted.isRedacted)) return;
    const values = [...writers.map((token) => Redacted.value(token)), versionAccessToken, bindingJournalToken];
    const others = [data.sandboxAccessToken, data.approvalAccessToken, ...Object.values(data.credentials)];
    if (!distinctAccessTokens(values) || values.some((token) => others.includes(token))) return;
    return Object.freeze({ ...tokens, authorize: data.authorizeRecord, send: data.sendFrontend });
  } catch {
    return;
  }
}

// During service creation an account row can gain a new dependent. The
// environment lease holder compares its entire current generation map.
// Between applies accept only the new generations on its returned receipt.
const matchingStage = (original, next, generations) =>
  next &&
  isDeepStrictEqual(original.generations, next.generations) &&
  isDeepStrictEqual(original.records, next.records) &&
  Object.entries(previewAccountLogicalIds).every(
    ([role, id]) =>
      original.accounts[role].uniqueId === next.accounts[role].uniqueId &&
      (!generations || generations[id] === next.accounts[role].generation)
  );

function installedVersion(installation, proof, phase) {
  const { desired, request, sandboxAccessToken: accessToken, bindings } = installation;
  const deployments = [{ deploymentId: bindings.approval.vercel_deployment_id, phase }];
  const reader = { desired, request, accessToken, deployments };
  const verified = (confirmation) =>
    confirmation?.state === "binding-confirmed" &&
    confirmation.binding_digest === proof.binding_digest &&
    confirmation.version === proof.version &&
    proof.version === "1";
  const settled = async (generations) => {
    if (!generations) return;
    const stage = await readPreviewRecordStage(reader);
    if (!matchingStage(proof.stage, stage, generations)) return;
    if (verified(await verifyPreviewRecordVersion({ installation, deployments, stage }))) return stage;
  };
  const pending = async (owned) => {
    if ((await owned()) !== true) return false;
    const stage = await readRecordsDuringEnvironmentApply(reader);
    if (!matchingStage(proof.stage, stage)) return false;
    return verified(await verifyRecordDuringEnvironmentApply({ installation, deployments, stage, owned }));
  };
  return { settled, pending };
}

export async function provisionInitialRecord({ current, prepared, pin, access }) {
  const checkpoint = await pin.beginRecord();
  if (checkpoint.state !== "record-pending") return;
  const { desired, bindings } = await Effect.runPromise(previewInitialServicesTarget(prepared, pin.database));
  if (!isDeepStrictEqual(current.scope.desired, desired)) return;
  const { request, accessToken } = current.scope;
  const {
    stateAccessToken,
    containerAccessToken,
    grantAccessToken,
    versionAccessToken,
    bindingJournalToken,
    authorize,
  } = access;
  const stage = await readPreviewRecordStage({ desired, accessToken, request, deployments: [] });
  const stillCurrent = async () => (await checkpoint.stillCurrent()) && current.stillRequested();
  if (!stage || !(await stillCurrent())) return;
  const installation = {
    desired,
    bindings,
    request,
    bindingJournalToken,
    sandboxAccessToken: accessToken,
    stillCurrent,
    deploymentOrigin: checkpoint.deploymentOrigin,
    claim: checkpoint.claim,
    approvalGeneration: checkpoint.approvalGeneration,
  };
  const permission = async (decision) => {
    const same = () => checkpoint.beforeWrite(decision.operation);
    return (
      (await same()) &&
      current.stillRequested() &&
      (await authorize(decision)) === true &&
      (await same()) &&
      current.stillRequested()
    );
  };
  const proof = await provisionPreviewRecord({
    installation: { ...installation, versionAccessToken, authorize: permission },
    deployments: [],
    stage,
    stateAccessToken,
    containerAccessToken,
    grantAccessToken,
  });
  if (proof.state !== "record-prepared" || !(await stillCurrent())) return;
  const services = installedVersion(installation, proof, "services");
  const controller = await checkpoint.beginServices();
  if (controller.state !== "prepared" || checkpoint.deploymentOrigin !== controller.deploymentOrigin) return;
  const deploymentId = bindings.approval.vercel_deployment_id;
  return {
    controller,
    pending: services.pending,
    async admit(receipt, probe) {
      const confirmed = await services.settled(receipt.generations);
      if (!confirmed || !(await probe.beforeRecordGrant())) return;
      const allowed = async (decision) =>
        decision.operation === "frontend" &&
        (await probe.beforeRecordGrant()) &&
        current.stillRequested() &&
        (await authorize(decision)) === true &&
        (await probe.beforeRecordGrant()) &&
        current.stillRequested();
      const admitted = await admitPreviewRecord({
        installation: { ...installation, authorize: allowed },
        stage: confirmed,
        deployments: [{ deploymentId, phase: "services" }],
        stateAccessToken,
        grantAccessToken,
      });
      if (
        admitted.state !== "record-admitted" ||
        admitted.binding_digest !== proof.binding_digest ||
        !(await probe.beforeRecordGrant())
      )
        return;
      const frontend = installedVersion(installation, admitted, "frontend");
      return (await frontend.settled(receipt.generations)) && frontend;
    },
  };
}
