import {
  isPreviewPaymentTopic,
  isTaggedPreviewWorkerOrigin,
  type PreviewPaymentTopic,
  previewAutomationQueues,
  previewPaymentQueues,
  previewProject,
  previewRegion,
  previewServiceOrigin,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { Config, Effect, Layer, Option } from "effect";
import { deploymentStageConfig } from "../../deployment/deployment-stage.config";
import { MetadataServerGoogleAccessToken } from "../google-cloud/google-access-token";
import {
  CloudTasksQueuePublisher,
  type CloudTasksQueueSettings,
} from "./cloud-tasks-queue-publisher";
import { QueueMessageSendError, QueuePublisher } from "./queue-publisher";

const automationUnitTopic = "workspace-email-automation-unit";

type CloudTasksSettings = Omit<CloudTasksQueueSettings, "queueIds">;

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
  if (
    queueId === nightly &&
    settings.audience !== previewServiceOrigin("tasks-worker") &&
    !isTaggedPreviewWorkerOrigin(settings.workerUrl)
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
 * Paid fulfillment and late payment recovery from the manual preview go only
 * to their dedicated sandbox queues and its tagged tasks worker. A manual
 * preview without them refuses the topic instead of using the shared default
 * queue, and nothing else may name them. Other publishers keep the default.
 */
const paymentTaskDestination = Effect.fn("workspace.paymentTaskDestination")(
  function* (topic: PreviewPaymentTopic, settings: CloudTasksSettings) {
    const { queueId, variable } = previewPaymentQueues[topic];
    const configured = yield* Config.option(Config.String(variable));
    const manualPreview =
      settings.audience === previewServiceOrigin("tasks-worker") ||
      isTaggedPreviewWorkerOrigin(settings.workerUrl);
    if (Option.isNone(configured) && !manualPreview) {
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

/** The queue and worker a topic's tasks go to, where it differs from the default. */
const taskDestination = Effect.fn("workspace.taskDestination")(function* (
  topic: string,
  settings: CloudTasksSettings
) {
  if (topic === automationUnitTopic) {
    return yield* automationTaskDestination(settings);
  }
  if (isPreviewPaymentTopic(topic)) {
    return yield* paymentTaskDestination(topic, settings);
  }
  return {};
});

export const ConfiguredCloudTasksPublisher = Layer.succeed(QueuePublisher, {
  publish: Effect.fn("workspace.publishCloudTask")(function* (publication) {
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
