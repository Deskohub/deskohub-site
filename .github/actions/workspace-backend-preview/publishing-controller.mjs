// A first grant can only extend this dispatch's verified service deployment.
// The protected caller performs the real frontend exchange on either side.
// Never resume from serialized policies, a former probe or a partial stage.
import { isDeepStrictEqual } from "node:util";
import {
  previewPublishingGrants, previewQueueTopics,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { readPublishingServices, verifyPublishingPrerequisites } from "./initial-service-inventory.mjs";
import { hasStringFields } from "./inventory-evidence.mjs";

const grants = new Map(previewPublishingGrants.map((grant) => [grant.logicalId, grant]));

// Compare each observation to the previous authorized write. Only that
// queue may have a new policy revision, even if the grants look unchanged.
const advanced = (previous, next, topic) =>
  hasStringFields(next, previewQueueTopics) &&
  previewQueueTopics.every((key) => (previous[key] !== next[key]) === (key === topic));

// Both the first install and a reviewed update use the same member
// sequence. Neither can skip a policy or accept a stale write receipt.
export function publishingSequence(queuePolicies, verify) {

  let previous = queuePolicies;
  const issued = new Set();
  let last;
  let pending = false;
  let closed = false;

  // IAM.Member changes a complete policy. Each serialized authorization
  // must see the exact previously acknowledged subset on all five queues.
  const approve = async (id, progress) => {
    const target = grants.get(id);
    if (!target || issued.has(id)) return false;
    const saved = structuredClone(progress);
    const policies = {};
    for (const topic of previewQueueTopics) {
      const expected = previewPublishingGrants
        .filter((grant) => grant.topic === topic && issued.has(grant.logicalId))
        .map((grant) => grant.account);
      if (!isDeepStrictEqual(saved[topic].enqueuers, expected)) return false;
      policies[topic] = saved[topic].etag;
    }
    if (!advanced(previous, policies, last) ||
        !await verify(saved) || !isDeepStrictEqual(saved, progress)) return false;
    previous = policies;
    issued.add(id);
    last = target.topic;
    return true;
  };

  return Object.freeze({
    async beforeWrite(id, progress) {
      if (closed || pending) {
        closed = true;
        return false;
      }
      pending = true;
      try {
        if (!await approve(id, progress)) closed = true;
      } catch {
        closed = true;
      } finally {
        pending = false;
      }
      return !closed;
    },

    complete(receipt) {
      if (closed) return false;
      closed = true;
      return !pending && issued.size === grants.size && advanced(previous, receipt.queuePolicies, last);
    },
  });
}

export function publishingCheckpoint(context, services, original, stillCurrent) {
  const { queuePolicies } = context.foundation;
  const sequence = publishingSequence(queuePolicies, async (saved) =>
    await verifyPublishingPrerequisites(context, services, saved) && await stillCurrent());
  let consumed=false;
  return Object.freeze({
    generations: Object.freeze({ ...services.generations }),
    queuePolicies: Object.freeze({ ...queuePolicies }),
    beforeWrite: async (id, progress) => !consumed && await sequence.beforeWrite(id, progress),
    async prepareProbe(result) {
      if (consumed) return;
      consumed=true;
      try {
        const receipt = structuredClone(result);
        if (!sequence.complete(receipt)) return;
        const verified = async () =>
          isDeepStrictEqual(original, await readPublishingServices(context, services, receipt)) &&
          await stillCurrent() && isDeepStrictEqual(receipt, result);
        if (!await verified()) return;
        let spent = false;
        return Object.freeze({
          deploymentOrigin: context.expected.deploymentOrigin,
          async recheck() {
            if (spent) return false;
            spent = true;
            return verified().catch(() => false);
          },
        });
      } catch {
        return;
      }
    },
  });
}
