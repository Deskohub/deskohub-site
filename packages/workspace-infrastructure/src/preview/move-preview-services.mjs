// Only the trusted controller selects the role, bindings, pins and stage.
import * as Redacted from "effect/Redacted";
import { updatedRuntimeRecord } from "./preview-runtime-record.ts";
import { movePreviewService } from "../../../../.github/actions/workspace-backend-preview/service-change-controller.mjs";
import { applyPreviewServiceChange } from "./preview-update-deploy.ts";

export { verifyMovedPreviewServices } from "../../../../.github/actions/workspace-backend-preview/service-change-controller.mjs";

const apply = ({ request, sandboxAccessToken }, input) =>
  applyPreviewServiceChange({ ...input, request, accessToken: Redacted.make(sandboxAccessToken) });

export const moveNextPreviewService = (input) =>
  movePreviewService(input, { apply, record: updatedRuntimeRecord });
