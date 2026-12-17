// Withdraws the direct enqueue grants from one PR's preview queue, for a
// protected main controller that holds the environment's Alchemy lease.
//
// One invocation touches exactly one canonical sandbox queue of the PR. Its
// policy must be exactly the single unconditional `roles/cloudtasks.enqueuer`
// binding of the topic's runtimes; `revokePreviewIamBinding` holds the
// read, authorize, write and readback rules.

import {
  previewEnvironmentResources,
  previewQueueEnqueuers,
  previewQueueTopics,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { PreviewQueueTopic } from "./preview-environment-queues";
import { cloudTasksOrigin } from "./preview-foundation-queues";
import type {
  PreviewIamRevocationInput,
  PreviewIamRevocationTarget,
} from "./preview-iam-revocation";

const enqueuerRole = "roles/cloudtasks.enqueuer";

export interface PreviewQueueRevocationInput extends PreviewIamRevocationInput {
  readonly topic: PreviewQueueTopic;
}

const decodeTopic = Schema.decodeUnknownOption(
  Schema.Literals(previewQueueTopics)
);

// Cloud Tasks reads policies by POST with the requested version as a body.
const readBody = JSON.stringify({ options: { requestedPolicyVersion: 3 } });

/** The queue and its expected enqueuers, or undefined for any doubt. */
const queueOf = (
  prNumber: number,
  topic: PreviewQueueTopic
): PreviewIamRevocationTarget | undefined => {
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) return undefined;
  const resources = previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber,
  });
  const queueId: string | undefined = resources.queues[topic];
  const enqueuers = previewQueueEnqueuers[topic];
  if (
    queueId === undefined ||
    enqueuers.length === 0 ||
    new Set(enqueuers).size !== enqueuers.length ||
    !enqueuers.every((e) => e === "api" || e === "worker")
  ) {
    return undefined;
  }
  const name = `projects/${resources.project}/locations/${resources.region}/queues/${queueId}`;
  return {
    resource: name,
    getMethod: "POST",
    getUrl: `${cloudTasksOrigin}/v2/${name}:getIamPolicy`,
    getBody: readBody,
    setUrl: `${cloudTasksOrigin}/v2/${name}:setIamPolicy`,
    role: enqueuerRole,
    members: new Set(
      enqueuers.map((e) => `serviceAccount:${resources.service_accounts[e]}`)
    ),
  };
};

export const queueTarget = ({ prNumber, topic }: PreviewQueueRevocationInput) =>
  Option.match(decodeTopic(topic), {
    onNone: () => undefined,
    onSome: (known) => queueOf(prNumber, known),
  });
