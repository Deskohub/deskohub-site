import { namesPreviewEnvironmentResource } from "@deskohub/workspace-cloud-run/preview-environment";
import {
  isManualPreviewServiceUrl,
  isPreviewQueueTopic,
  isTaggedPreviewWorkerOrigin,
  manualPreviewRefusedServices,
  type PreviewQueueTopic,
  previewAutomationQueues,
  previewCacheInvalidationQueue,
  previewProject,
  previewRegion,
  previewServiceOrigin,
  previewTopicQueues,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { Config, Effect, Layer, Option } from "effect";
import { deploymentStageConfig } from "../../deployment/deployment-stage.config";
import { MetadataServerGoogleAccessToken } from "../google-cloud/google-access-token";
import {
  CloudTasksQueuePublisher,
  type CloudTasksQueueSettings,
} from "./cloud-tasks-queue-publisher";
import {
  PreviewTaskPublication,
  publishPreviewTask,
} from "./preview-task-publication";
import { QueueMessageSendError, QueuePublisher } from "./queue-publisher";
import type { WorkspaceQueueTopic } from "./workspace-queue-topics";

/** Only production containers have an approved recovery queue. */
export const recoveryWakeEnabled = Config.all({
  stage: Config.String("WORKSPACE_DEPLOYMENT_STAGE"),
  project: Config.String("WORKSPACE_TASKS_PROJECT_ID"),
}).pipe(
  Effect.map(
    ({ stage, project }) =>
      stage === "production" && project === "deskohub-workspace-production"
  ),
  Effect.orElseSucceed(() => false)
);

const automationUnitTopic = "workspace-email-automation-unit";
const cacheInvalidationTopic =
  "workspace-cache-invalidation" satisfies WorkspaceQueueTopic;

/**
 * Topics the manual preview has no sandbox queue for. Fio polls need bank
 * access. Campaign sends and recovery wakes have no isolated destination.
 */
const manualPreviewRefusedTopics: ReadonlySet<string> =
  new Set<WorkspaceQueueTopic>([
    "workspace-fio-account-poll",
    "workspace-recovery-wake",
    "workspace-email-campaign-send",
  ]);

type CloudTasksSettings = Omit<CloudTasksQueueSettings, "queueIds">;

/**
 * Whether any task setting names a manual preview service, even when the
 * rest of the destination is incomplete or belongs elsewhere.
 */
const isManualPreviewPublisher = (settings: CloudTasksSettings) =>
  isManualPreviewServiceUrl(settings.audience) ||
  isManualPreviewServiceUrl(settings.workerUrl);

/**
 * Whether the publisher is a manual preview service. Cloud Run names the
 * service even when both task URLs have drifted, and any task setting that
 * names a manual preview service counts too.
 */
const isManualPreviewRuntime = Effect.fn("workspace.isManualPreviewRuntime")(
  function* (settings: CloudTasksSettings) {
    const service = yield* Config.String("K_SERVICE").pipe(
      Config.withDefault("")
    );
    return (
      manualPreviewRefusedServices.has(service) ||
      isManualPreviewPublisher(settings)
    );
  }
);

/**
 * The manual preview queue only delivers to a generation tag of the manual
 * tasks worker in the approved sandbox, with that worker as the audience.
 */
const isManualPreviewDestination = (settings: CloudTasksSettings) =>
  settings.projectId === previewProject &&
  settings.location === previewRegion &&
  settings.audience === previewServiceOrigin("tasks-worker") &&
  isTaggedPreviewWorkerOrigin(settings.workerUrl);

/** The sandbox queue a preview worker may use, or nothing. */
const approvedAutomationQueue = (
  queueId: string,
  settings: CloudTasksSettings
) => {
  const { manual, nightly } = previewAutomationQueues;
  if (queueId === manual && isManualPreviewDestination(settings)) {
    return manual;
  }
  // This explicit automation origin can differ from the default origin
  // checked when the publisher first read its settings.
  if (
    queueId === nightly &&
    !isManualPreviewPublisher(settings) &&
    !namesPreviewEnvironmentResource(settings.workerUrl)
  ) {
    return nightly;
  }
  return undefined;
};

/**
 * Preview workers must name their sandbox automation queue rather than fall
 * back to the default queue. Each queue accepts only its own workers.
 */
const automationTaskDestination = Effect.fn(
  "workspace.automationTaskDestination"
)(function* (settings: CloudTasksSettings) {
  const queueId = yield* Config.option(
    Config.String("WORKSPACE_AUTOMATION_TASKS_QUEUE_ID")
  );
  // Only Cloud Run sets this; Vercel previews never publish automation units.
  const cloudRunStage = yield* Config.String("WORKSPACE_DEPLOYMENT_STAGE").pipe(
    Config.withDefault("")
  );
  if (Option.isNone(queueId)) {
    return cloudRunStage === "preview"
      ? yield* new QueueMessageSendError({ topic: automationUnitTopic })
      : {};
  }

  const stage = yield* deploymentStageConfig;
  const workerUrl = yield* Config.NonEmptyString(
    "WORKSPACE_PREVIEW_WORKER_ORIGIN"
  );
  const automationQueueId = approvedAutomationQueue(queueId.value, {
    ...settings,
    workerUrl,
  });
  if (stage !== "preview" || automationQueueId === undefined) {
    return yield* new QueueMessageSendError({ topic: automationUnitTopic });
  }
  return { queueIds: { [automationUnitTopic]: automationQueueId }, workerUrl };
});

/**
 * Manual previews require the queue setting from the topic's approved
 * opt-in and a tagged sandbox destination. Other publishers use defaults.
 */
const previewTaskDestination = Effect.fn("workspace.previewTaskDestination")(
  function* (
    topic: PreviewQueueTopic | typeof cacheInvalidationTopic,
    settings: CloudTasksSettings
  ) {
    const { queueId, variable } =
      topic === cacheInvalidationTopic
        ? previewCacheInvalidationQueue
        : previewTopicQueues[topic];
    const configured = yield* Config.option(Config.String(variable));
    const manual =
      topic === cacheInvalidationTopic
        ? yield* isManualPreviewRuntime(settings)
        : isManualPreviewPublisher(settings);
    if (Option.isNone(configured) && !manual) {
      return {};
    }
    // Only the manual Cloud Run preview sets its stage; Vercel never does.
    const cloudRunStage = yield* Config.String(
      "WORKSPACE_DEPLOYMENT_STAGE"
    ).pipe(Config.withDefault(""));
    if (
      cloudRunStage !== "preview" ||
      Option.getOrUndefined(configured) !== queueId ||
      !isManualPreviewDestination(settings)
    ) {
      return yield* new QueueMessageSendError({ topic });
    }
    return { queueIds: { [topic]: queueId } };
  }
);

/**
 * Whether this runtime is one PR's preview service. Cloud Run names it, so
 * the name decides even when the stage or task settings say otherwise.
 */
const isPreviewEnvironmentRuntime = Config.String("K_SERVICE").pipe(
  Config.withDefault(""),
  Config.map(namesPreviewEnvironmentResource)
);

/** Whether a task setting names a PR's worker, audience or invoker. */
const namesPreviewEnvironmentDestination = (settings: CloudTasksSettings) =>
  [
    settings.audience,
    settings.workerUrl,
    settings.invokerServiceAccountEmail,
  ].some(namesPreviewEnvironmentResource);

/** The queue and worker a topic's tasks go to, where it differs from the default. */
const taskDestination = Effect.fn("workspace.taskDestination")(function* (
  topic: string,
  settings: CloudTasksSettings
) {
  if (
    manualPreviewRefusedTopics.has(topic) &&
    (yield* isManualPreviewRuntime(settings))
  ) {
    return yield* new QueueMessageSendError({ topic });
  }
  if (topic === automationUnitTopic) {
    return yield* automationTaskDestination(settings);
  }
  if (topic === cacheInvalidationTopic || isPreviewQueueTopic(topic)) {
    return yield* previewTaskDestination(topic, settings);
  }
  return {};
});

/**
 * Publishes through the deployment's Cloud Tasks settings. Only the dedicated
 * per-PR publication may reach a PR's preview environment: when the caller
 * provides `PreviewTaskPublication`, every topic goes through it alone.
 * Without it a PR runtime refuses every topic here, and no other runtime may
 * name a PR's destination.
 */
export const ConfiguredCloudTasksPublisher = Layer.succeed(QueuePublisher, {
  publish: Effect.fn("workspace.publishCloudTask")(function* (publication) {
    if (
      publication.topic === "workspace-recovery-wake" &&
      !(yield* recoveryWakeEnabled)
    ) {
      return yield* new QueueMessageSendError({ topic: publication.topic });
    }
    const preview = yield* Effect.serviceOption(PreviewTaskPublication);
    if (Option.isSome(preview)) {
      return yield* publishPreviewTask(preview.value, publication);
    }
    if (
      yield* isPreviewEnvironmentRuntime.pipe(Effect.orElseSucceed(() => true))
    ) {
      return yield* new QueueMessageSendError({ topic: publication.topic });
    }
    const settings = yield* Config.all({
      projectId: Config.String("WORKSPACE_TASKS_PROJECT_ID"),
      location: Config.String("WORKSPACE_TASKS_LOCATION"),
      audience: Config.String("WORKSPACE_TASKS_AUDIENCE"),
      invokerServiceAccountEmail: Config.String(
        "WORKSPACE_TASKS_INVOKER_EMAIL"
      ),
      workerUrl: Config.String("WORKSPACE_PREVIEW_WORKER_ORIGIN").pipe(
        Config.orElse(() => Config.String("WORKSPACE_TASKS_AUDIENCE"))
      ),
    }).pipe(
      Effect.mapError(
        () => new QueueMessageSendError({ topic: publication.topic })
      )
    );
    if (namesPreviewEnvironmentDestination(settings)) {
      return yield* new QueueMessageSendError({ topic: publication.topic });
    }
    const destination = yield* taskDestination(
      publication.topic,
      settings
    ).pipe(
      Effect.mapError(
        () => new QueueMessageSendError({ topic: publication.topic })
      )
    );
    return yield* Effect.flatMap(QueuePublisher, (publisher) =>
      publisher.publish(publication)
    ).pipe(
      Effect.provide(
        CloudTasksQueuePublisher({ ...settings, ...destination }).pipe(
          Layer.provide(MetadataServerGoogleAccessToken)
        )
      )
    );
  }),
});
