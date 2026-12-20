import { isDeepStrictEqual } from "node:util";
import {
  previewFrontendGrantLogicalId, previewInitialServiceLogicalIds,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { publishingCheckpoint } from "./publishing-controller.mjs";
import { firstWritePermissions } from "./first-write-permissions.mjs";
import {
  readInitialServices, verifyBeforeFrontend, verifyServicePrerequisites,
} from "./initial-service-inventory.mjs";

// A continuation of the fresh pin, never a way to resume a prior rollout.
// One deployment gets access, last, after all services and invokers are
// observed and the original approval and database have been rechecked.
export function initialServiceCheckpoint(context) {
  const { reader, foundation, unchanged, expected, created } = context;
  const current = async () => await verifyServicePrerequisites(reader, foundation, created, context.recordDeployment) && await unchanged();
  let granted;
  const permissions = firstWritePermissions(previewInitialServiceLogicalIds, current, {
    logicalId: previewFrontendGrantLogicalId,
    async check(evidence) {
      const snapshot = structuredClone(evidence);
      if (!await verifyBeforeFrontend(reader, expected, snapshot) ||
          !isDeepStrictEqual(evidence, snapshot)) return false;
      granted = snapshot;
      return true;
    },
  });
  return Object.freeze({
    state: "prepared",
    deploymentOrigin: expected.deploymentOrigin,
    beforeWrite: permissions.beforeWrite,
    async prepareProbe(result) {
      if (!permissions.finish() || !granted) return;
      try {
        const receipt = structuredClone(result);
        const { [previewFrontendGrantLogicalId]: frontend, ...invokers } = receipt.grants;
        if (!frontend || !isDeepStrictEqual(granted, { identities: receipt.identities, grants: invokers })) return;
        const stillCurrent = async () => await unchanged() && isDeepStrictEqual(result, receipt);
        const first = await readInitialServices(context, receipt);
        if (!first || !await stillCurrent()) return;
        return serviceProbe(context, receipt, first, stillCurrent);
      } catch {
        return;
      }
    },
  });
}

// Only the verified origin leaves the controller. Consume the comparison
// before the first await so simultaneous callers cannot share a result.
function serviceProbe(context, receipt, first, stillCurrent) {
  let consumed = false;
  const recheck = async () => {
    if (consumed) return false;
    consumed = true;
    try {
      return isDeepStrictEqual(first, await readInitialServices(context, receipt)) && await stillCurrent();
    } catch {
      return false;
    }
  };
  return Object.freeze({
    deploymentOrigin: context.expected.deploymentOrigin,
    recheck,
    ...(context.recordDeployment && {
      async beforeRecordGrant() {
        return !consumed && isDeepStrictEqual(first, await readInitialServices(context,receipt)) &&
          await stillCurrent() && !consumed;
      },
    }),
    async beginPublishing() {
      if (await recheck()) return publishingCheckpoint(context, receipt, first, stillCurrent);
    },
  });
}
