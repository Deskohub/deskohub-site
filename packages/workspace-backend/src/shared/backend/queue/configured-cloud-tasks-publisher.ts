import {
  isTaggedPreviewWorkerOrigin,
  previewAutomationQueues,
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

type CloudTasksSettings = Omit<CloudTasksQueueSettings, "automationQueueId">;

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
  return { automationQueueId, workerUrl };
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
    const destination =
      publication.topic === automationUnitTopic
        ? yield* automationTaskDestination(settings).pipe(
            Effect.mapError(
              () => new QueueMessageSendError({ topic: publication.topic })
            )
          )
        : {};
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
