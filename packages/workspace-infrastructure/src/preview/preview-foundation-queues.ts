// The Cloud Tasks create contract of one PR's first foundation rollout: for
// every queue the draining declaration holds, the exact requests Alchemy's
// CloudTasks.Queue provider makes to create it, and a check of Google's
// answers. It sends nothing and grants no authority; a protected transport
// decides whether each request may go out.
//
// Every name and setting comes from the shared preview environment
// constants and the PR number alone; callers cannot pass one.

import {
  previewEnvironmentResources,
  previewQueueLogicalIds,
  previewQueueRetryConfigs,
  previewQueueTopics,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import type { ResourceState } from "alchemy/State/ResourceState";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** Cloud Tasks' global host, as the installed provider calls it. */
export const cloudTasksOrigin = "https://cloudtasks.googleapis.com";

/** One queue's create requests and the check of Google's answer to them. */
export interface PreviewFoundationQueue {
  /** The queue's top-level logical ID in the per-PR stack. */
  readonly logicalId: string;
  /** The GET the provider sends to read the queue, before and after create. */
  readonly readUrl: string;
  /** The POST that creates the queue. */
  readonly createUrl: string;
  /** The exact JSON body of that POST. */
  readonly body: {
    readonly name: string;
    readonly retryConfig: {
      readonly maxAttempts: number;
      readonly maxRetryDuration: string;
      readonly minBackoff: string;
      readonly maxBackoff: string;
      readonly maxDoublings: number;
    };
  };
  /**
   * The queue's full resource name when `text` is a 200 POST or GET answer
   * for exactly this queue, running with exactly its retry settings and no
   * target override; otherwise `undefined`.
   */
  readonly identity: (text: string) => string | undefined;
  /** The provider reads the queue again after it creates it. */
  readonly readAfterCreate: true;
}

// Cloud Tasks' defaults for a queue created through the API. A queue whose
// limits differ was not freshly created by us.
const defaultMaxDispatchesPerSecond = 500;
const defaultMaxConcurrentDispatches = 1000;

const durationPattern = /^([0-9]+(?:\.[0-9]+)?)s$/;

// Google may answer `60s` as `60.000s`. Compare durations by value, as the
// provider does before deciding whether to patch.
const seconds = (duration: string) => {
  const match = durationPattern.exec(duration);
  return match ? Number(match[1]) : undefined;
};

const sameDuration = (left: string, right: string) => {
  const value = seconds(left);
  return value !== undefined && value === seconds(right);
};

// Exactly the fields Cloud Tasks v2 reports for such a queue. Any target
// override, purge, pause or unknown field fails the decode.
const answeredQueue = (
  name: string,
  maxAttempts: number,
  maxDoublings: number
) =>
  Schema.Struct({
    name: Schema.Literal(name),
    state: Schema.Literal("RUNNING"),
    retryConfig: Schema.Struct({
      maxAttempts: Schema.Literal(maxAttempts),
      maxRetryDuration: Schema.String,
      minBackoff: Schema.String,
      maxBackoff: Schema.String,
      maxDoublings: Schema.Literal(maxDoublings),
    }),
    rateLimits: Schema.Struct({
      maxDispatchesPerSecond: Schema.Literal(defaultMaxDispatchesPerSecond),
      maxConcurrentDispatches: Schema.Literal(defaultMaxConcurrentDispatches),
      // Output-only, derived by Cloud Tasks from the dispatch rate.
      maxBurstSize: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
    }),
    // Logging sampled at zero is Cloud Tasks' own default of no logging.
    stackdriverLoggingConfig: Schema.optional(
      Schema.Struct({ samplingRatio: Schema.optional(Schema.Literal(0)) })
    ),
  });

const exactly = { onExcessProperty: "error" } as const;

const retryDurations = (retry: PreviewFoundationQueue["body"]["retryConfig"]) =>
  Schema.makeFilter<{
    readonly retryConfig: PreviewFoundationQueue["body"]["retryConfig"];
  }>(
    ({ retryConfig }) =>
      sameDuration(retryConfig.maxRetryDuration, retry.maxRetryDuration) &&
      sameDuration(retryConfig.minBackoff, retry.minBackoff) &&
      sameDuration(retryConfig.maxBackoff, retry.maxBackoff)
  );

const foundationQueue = (
  resources: ReturnType<typeof previewEnvironmentResources>,
  topic: (typeof previewQueueTopics)[number]
): PreviewFoundationQueue => {
  const parent = `projects/${resources.project}/locations/${resources.region}`;
  const name = `${parent}/queues/${resources.queues[topic]}`;
  const retry = previewQueueRetryConfigs[topic];
  const retryConfig = {
    maxAttempts: retry.maxAttempts,
    maxRetryDuration: retry.maxRetryDuration,
    minBackoff: retry.minBackoff,
    maxBackoff: retry.maxBackoff,
    maxDoublings: retry.maxDoublings,
  };
  const decode = Schema.decodeUnknownOption(
    Schema.fromJsonString(
      answeredQueue(
        name,
        retryConfig.maxAttempts,
        retryConfig.maxDoublings
      ).check(retryDurations(retryConfig))
    )
  );
  return Object.freeze({
    logicalId: previewQueueLogicalIds[topic],
    readUrl: `${cloudTasksOrigin}/v2/${name}`,
    createUrl: `${cloudTasksOrigin}/v2/${parent}/queues`,
    body: Object.freeze({ name, retryConfig: Object.freeze(retryConfig) }),
    identity: (text: string) => {
      const queue = Option.getOrUndefined(decode(text, exactly));
      if (!queue) return;
      return queue.name;
    },
    readAfterCreate: true,
  });
};

/**
 * Every queue of the PR's draining foundation, in declaration order, with
 * the exact requests the installed provider sends to create it. Throws for
 * a PR number that names no preview environment.
 */
export const previewFoundationQueues = (
  prNumber: number
): ReadonlyArray<PreviewFoundationQueue> => {
  const resources = previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber,
  });
  return Object.freeze(
    previewQueueTopics.map((topic) => foundationQueue(resources, topic))
  );
};

/**
 * A persisted queue has the creation props and the same Google response,
 * plus Alchemy's project, location and queue ID. Check both the deletion
 * plan and any interrupted marker against this single contract.
 */
export const previewQueueStateContract = (
  resources: ReturnType<typeof previewEnvironmentResources>,
  topic: (typeof previewQueueTopics)[number]
) => {
  const { logicalId: id, body, readUrl } = foundationQueue(resources, topic);
  const { region: location, project } = resources;
  const queueId = resources.queues[topic];
  const retryConfig = body.retryConfig;
  const { name } = body;
  const attributes = Schema.decodeUnknownOption(
    Schema.Struct({
      ...answeredQueue(name, retryConfig.maxAttempts, retryConfig.maxDoublings)
        .fields,
      project: Schema.Literal(project),
      location: Schema.Literal(location),
      queueId: Schema.Literal(queueId),
    }).check(retryDurations(retryConfig)),
    exactly
  );
  return {
    id,
    readUrl,
    props: { queueId, location, retryConfig },
    matches: (value: ResourceState["attr"]) => Option.isSome(attributes(value)),
  };
};
