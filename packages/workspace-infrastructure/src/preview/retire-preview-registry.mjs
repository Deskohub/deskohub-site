// Simulated providers only. No workflow loads these operations.
import { Redacted } from "effect";
import { deleteDrainedPreviewRegistry } from "../../../../.github/actions/workspace-backend-preview/registry-deletion.mjs";
import { retireRegistry } from "../../../../.github/actions/workspace-backend-preview/registry-retirement-controller.mjs";
import { previewRemovalRequest } from "./preview-removal-request.mjs";
import { applyRegistryRetirement } from "./preview-registry-retirement.ts";
export { verifyPreviewCloudRemoval } from "../../../../.github/actions/workspace-backend-preview/registry-retirement-controller.mjs";

const apply = ({desired, request, accessToken, generations, created, imageDigest, authorize, recheck}) =>
  applyRegistryRetirement({
    prNumber: Number(desired.resources.pr_number), accessToken: Redacted.make(accessToken), request, generations, created,
    remove: (owned) => deleteDrainedPreviewRegistry({
      desired, accessToken, created, imageDigest,
      request: previewRemovalRequest(request, owned, recheck),
      authorize: async () => await authorize(owned) === true && await owned(),
    }),
  });

export const retirePreviewRegistry = (input) => retireRegistry(input, apply);
