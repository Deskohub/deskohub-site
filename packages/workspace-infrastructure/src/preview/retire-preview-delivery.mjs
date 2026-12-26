// Synthetic-only integration boundary. No workflow loads these operations.
import { Redacted } from "effect";
import { deleteRetiredPreviewAccount } from "../../../../.github/actions/workspace-backend-preview/account-deletion.mjs";
import { deleteDrainedDatabaseSecret, deleteDrainedSettingsSecret } from "../../../../.github/actions/workspace-backend-preview/secret-deletion.mjs";
import { retireDelivery } from "../../../../.github/actions/workspace-backend-preview/delivery-controller.mjs";
import { deletingRow } from "../../../../.github/actions/workspace-backend-preview/queue-removal-history.mjs";
import { deleteChangedPreviewService, deleteDrainedPreviewService } from "../../../../.github/actions/workspace-backend-preview/service-deletion.mjs";
import { recordRetirementAccess, retireDeploymentRecord } from "./retire-deployment-record.mjs";
import { previewRemovalRequest } from "./preview-removal-request.mjs";
import { applyDeliveryOperation, applyUpdatedDeliveryOperation } from "./preview-delivery-operation.ts";
import { applyDeliveryRetirement, applyUpdatedDeliveryRetirement } from "./preview-delivery-retirement.ts";

const apply = (input) => {
  const { desired, request, step, accessToken, policyEtag, generations, bindings, authorize, history } = input;
  const base = { request, accessToken: Redacted.make(accessToken), generations, bindings, stepId: step.id };
  if (step.kind === "grant") {
    const retire = history ? applyUpdatedDeliveryRetirement : applyDeliveryRetirement;
    return retire({ ...base, policyEtag, authorize });
  }
  const remove = async (owned) => {
    const reader = { desired, accessToken, request: previewRemovalRequest(request, owned, input.recheck) };
    const permission = async () => await authorize(owned) === true && await owned();
    if (step.kind === "service") {
      const service = {...reader,role:step.target,service:input.service,authorize:permission};
      return history ? deleteChangedPreviewService({...service,history}) : deleteDrainedPreviewService(service);
    }
    if (step.kind === "secret") {
      const marker = await deletingRow(reader, step.rows[0].logicalId);
      const retire = step.target === "database" ? deleteDrainedDatabaseSecret
        : step.target === "settings" ? deleteDrainedSettingsSecret : undefined;
      return !!marker && !!retire && retire({
        ...reader, policyEtag, secret: { ...input.secret, generation: marker.generation },
        version: input.version, authorize: permission,
      });
    }
    if (step.kind === "account") return deleteRetiredPreviewAccount({
      ...reader, policyEtag, role: step.target, uniqueId: input.identity, authorize: permission,
    });
    return false;
  };
  const operation = { ...base, identity: input.identity, remove };
  return history
    ? applyUpdatedDeliveryOperation({...operation,serviceGeneration:String(history.length+1)})
    : applyDeliveryOperation(operation);
};

export async function retireNextPreviewDelivery(input) {
  try {
    const access = recordRetirementAccess(input);
    if (access) {
      return await retireDelivery(input, (operation) =>
        operation.step.kind === "record" ? retireDeploymentRecord(operation, access) : apply(operation)
      );
    }
  } catch {
    // Refuse malformed options before reading any provider state.
  }
  return { state: "unknown", reason: "delivery-unverified" };
}
