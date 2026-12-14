import { taggedCloudRunOrigin } from "@deskohub/workspace-cloud-run/preview-generation";
import type { PreviewServiceReadback } from "./preview-deployment";
import {
  type PreviewRole,
  type PreviewTarget,
  previewRevision,
  previewRoles,
  previewServiceOrigin,
  previewServiceProps,
} from "./preview-services";

/** What Cloud Run reports once a service converged on the stack's props. */
export const previewReadback = (
  role: PreviewRole,
  target?: PreviewTarget
): PreviewServiceReadback => {
  const desired = previewServiceProps(role, target);
  const uri = previewServiceOrigin(role);
  return {
    uri,
    template: desired.template,
    labels: desired.labels,
    terminalCondition: { state: "CONDITION_SUCCEEDED" },
    latestReadyRevision: target
      ? previewRevision(role, target)
      : desired.template.revision,
    trafficStatuses: desired.traffic.map(({ revision, tag, percent }) => ({
      revision,
      tag,
      percent,
      uri: tag && taggedCloudRunOrigin(uri, tag),
    })),
  };
};

/** Every preview service converged on one target, or on the seed. */
export const previewReadbackSnapshot = (target?: PreviewTarget) =>
  new Map<PreviewRole, PreviewServiceReadback>(
    previewRoles.map((role) => [role, previewReadback(role, target)])
  );
