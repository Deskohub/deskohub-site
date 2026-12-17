// Synthetic-only integration boundary. No workflow loads these operations.
import { Redacted } from "effect";
import { deleteRetiredPreviewAccount } from "../../../../.github/actions/workspace-backend-preview/account-deletion.mjs";
import { deleteDrainedDatabaseSecret } from "../../../../.github/actions/workspace-backend-preview/database-secret-deletion.mjs";
import { retireDelivery } from "../../../../.github/actions/workspace-backend-preview/delivery-controller.mjs";
import { deletingRow } from "../../../../.github/actions/workspace-backend-preview/queue-removal-history.mjs";
import { deleteDrainedPreviewService } from "../../../../.github/actions/workspace-backend-preview/service-deletion.mjs";
import { previewRemovalRequest } from "./preview-removal-request.mjs";
import { applyDeliveryOperation } from "./preview-delivery-operation.ts";
import { applyDeliveryRetirement } from "./preview-delivery-retirement.ts";

const apply = (input) => {
  const { desired, request, step, accessToken, policyEtag, generations, bindings, authorize } = input;
  const base = { request, accessToken: Redacted.make(accessToken), generations, bindings, stepId: step.id };
  if (step.kind === "grant") return applyDeliveryRetirement({ ...base, policyEtag, authorize });
  const remove = async (owned) => {
    const reader = { desired, accessToken, request: previewRemovalRequest(request, owned, input.recheck) };
    const permission = async () => await authorize(owned) === true && await owned();
    if (step.kind === "service") return deleteDrainedPreviewService({
      ...reader, role: step.target, service: input.service, authorize: permission,
    });
    if (step.kind === "secret") {
      const marker = await deletingRow(reader, step.rows[0].logicalId);
      return !!marker && deleteDrainedDatabaseSecret({
        ...reader, policyEtag, secret: { ...input.database, generation: marker.generation },
        version: input.version, authorize: permission,
      });
    }
    if (step.kind === "account") return deleteRetiredPreviewAccount({
      ...reader, policyEtag, role: step.target, uniqueId: input.identity, authorize: permission,
    });
    return false;
  };
  return applyDeliveryOperation({ ...base, identity: input.identity, remove });
};

export const retireNextPreviewDelivery = (input) => retireDelivery(input, apply);
