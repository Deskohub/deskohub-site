import {
  previewQueueEnqueuerLogicalId,
  previewQueueEnqueuers,
  previewQueueLogicalIds,
  previewQueueTopics,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { memberRow } from "./foundation-grants.test-utils.mjs";
import { previewStateKey } from "./preview-state.mjs";
import { member, queueName } from "./queue.test-utils.mjs";

/** The canonical direct enqueue grant of one runtime on one topic's queue. */
export const enqueueGrantFor = (desired, topic, enqueuer) => ({
  kind: "cloudtasks.queue",
  name: queueName(desired, topic),
  role: "roles/cloudtasks.enqueuer",
  member: member(desired, enqueuer),
});

/** The stage key and logical ID of one runtime's enqueue grant row. */
export const enqueueGrantKey = (desired, topic, enqueuer) => {
  const logicalId = previewQueueEnqueuerLogicalId(previewQueueLogicalIds[topic], enqueuer);
  return { logicalId, key: previewStateKey(desired.environment_id, logicalId) };
};

/**
 * Records a settled grant row for every producer of each topic, as a
 * published stage holds them. Returns each row's key by topic and runtime.
 */
export const deployQueueGrants = (world, desired, topics = previewQueueTopics) =>
  Object.fromEntries(topics.map((topic) => [
    topic,
    Object.fromEntries(previewQueueEnqueuers[topic].map((enqueuer) => {
      const { logicalId, key } = enqueueGrantKey(desired, topic, enqueuer);
      world.putObject(key, memberRow(logicalId, enqueueGrantFor(desired, topic, enqueuer)));
      return [enqueuer, key];
    })),
  ]));
