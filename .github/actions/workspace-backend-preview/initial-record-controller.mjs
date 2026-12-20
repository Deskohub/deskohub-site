// Take one installation from a fresh database pin. A job that reconstructs
// its inputs from a later request cannot resume an unfinished creation.
import { isDeepStrictEqual } from "node:util";
import { readPreviewRecordStage } from "./deployment-stage.mjs";
import { readPinnedPreviewFoundation } from "./foundation-inventory.mjs";
import { initialServiceCheckpoint } from "./initial-service-controller.mjs";
import { refuse } from "./inventory-evidence.mjs";
import { generationPattern } from "./preview-state.mjs";

const blocked = () => refuse("deployment-binding-unverified");

export async function initialRecordCheckpoint(context, claim, approvalGeneration) {
  const { reader, expected, unchanged, created, foundation } = context;
  const { desired, accessToken, request } = reader;
  const { approval, deploymentOrigin } = expected;
  const deploymentId = approval.vercel_deployment_id;
  if (typeof approvalGeneration !== "string" || !generationPattern.test(approvalGeneration)) return blocked();
  const inventory = (deployments) => readPreviewRecordStage({ desired, accessToken, request, deployments });
  let closed = false;
  let spent = false;
  // Do not cache a positive observation. Even an unrelated ledger write
  // ends the right to continue this particular sequence of mutations.
  const stillCurrent = async () => {
    if (closed) return false;
    try {
      if (!(await unchanged())) closed = true;
    } catch {
      closed = true;
    }
    return !closed;
  };
  if (!(await inventory([])) || !(await stillCurrent())) return blocked();

  return Object.freeze({
    state: "record-pending",
    claim: Object.freeze(structuredClone(claim)),
    approvalGeneration,
    deploymentOrigin,
    stillCurrent,
    async beforeWrite(operation) {
      if (spent || closed) return false;
      const installed = ["intent", "version", "confirmed", "api", "worker"].includes(operation);
      if (!installed && operation !== "container") return false;
      try {
        const sample = await readPinnedPreviewFoundation(reader, created, installed ? deploymentId : undefined);
        if (!isDeepStrictEqual(foundation, sample)) closed = true;
        return stillCurrent();
      } catch {
        closed = true;
        return false;
      }
    },
    async beginServices() {
      if (closed || spent) return blocked();
      spent = true;
      try {
        const declarations = [{ deploymentId, phase: "services" }];
        const installed = await inventory(declarations);
        if (
          installed &&
          isDeepStrictEqual(installed.accounts, foundation.accounts) &&
          isDeepStrictEqual(foundation, await readPinnedPreviewFoundation(reader, created, deploymentId)) &&
          isDeepStrictEqual(installed, await inventory(declarations)) &&
          (await stillCurrent())
        ) {
          return initialServiceCheckpoint({
            ...context,
            unchanged: stillCurrent,
            recordDeployment: deploymentId,
          });
        }
      } catch {
        // The consumed database checkpoint is never replayed.
      }
      closed = true;
      return blocked();
    },
  });
}
