// Only the state store, grant remover and container remover receive a
// write credential. The retirement controller reads all prior evidence
// independently with its read credentials.
import { types } from "node:util";
import { Redacted } from "effect";
import { ownDataFields } from "@deskohub/workspace-cloud-run/data-fields";
import { separateRetirementAccess } from "../../../../.github/actions/workspace-backend-preview/delivery-controller.mjs";
import { markedDeploymentSecret } from "../../../../.github/actions/workspace-backend-preview/environment-secret.mjs";
import { copyDataFields } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { deleteDrainedDeploymentSecret } from "../../../../.github/actions/workspace-backend-preview/secret-deletion.mjs";
import { applyPreviewRecordRemoval } from "./preview-record-retirement.ts";
import { previewRemovalRequest } from "./preview-removal-request.mjs";

const fields = ["stateAccessToken", "grantAccessToken", "deleteAccessToken"];

export function recordRetirementAccess(input) {
  if (types.isProxy(input)) return;
  if (!("recordRetirementAccess" in input)) return {};
  const data = ownDataFields(input);
  if (!data || !Object.hasOwn(data, "bindingJournalToken") || types.isProxy(data.recordRetirementAccess)) return;
  const access = copyDataFields(data.recordRetirementAccess, fields);
  if (!access || !Object.values(access).every(Redacted.isRedacted)) return;
  const values = Object.values(access).map((token) => Redacted.value(token));
  if (!separateRetirementAccess(data, ...values) ||
      Object.values(data.credentials).some((token) => values.includes(token))) return;
  return Object.freeze(access);
}

export function retireDeploymentRecord(input, access) {
  const { desired, request, step, record, authorize, recheck, replacement } = input;
  const { deploymentId, secret, version } = record;
  const { stateAccessToken, grantAccessToken, deleteAccessToken } = access;
  if (!stateAccessToken) return;
  const { remove, deployments, generations } = step;
  const common = { prNumber: Number(desired.resources.pr_number), stateAccessToken, request, deployments, generations, remove,
    ...(replacement ? { replacement } : {}) };
  if (remove !== "container") {
    return applyPreviewRecordRemoval({
      ...common, accessToken: grantAccessToken, policyEtag: secret.policyEtag, authorize,
    });
  }
  return applyPreviewRecordRemoval({
    ...common,
    accessToken: deleteAccessToken,
    secretEtag: secret.etag,
    deleteContainer: async (owned) => {
      const reader = {
        desired,
        accessToken: Redacted.value(deleteAccessToken),
        request: previewRemovalRequest(request, owned, recheck),
      };
      const marker = await (await markedDeploymentSecret(reader, deploymentId))();
      return !!marker && deleteDrainedDeploymentSecret({
        ...reader, owned, deploymentId, version, policyEtag: secret.policyEtag,
        secret: { generation: marker.generation, createTime: secret.createTime, etag: secret.etag },
        authorize: async () => await authorize(owned) === true && await owned(),
      });
    },
  });
}
