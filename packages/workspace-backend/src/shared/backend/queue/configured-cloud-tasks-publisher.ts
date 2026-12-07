import { Config, Effect, Layer, Option } from "effect";
import { deploymentStageConfig } from "../../deployment/deployment-stage.config";
import { MetadataServerGoogleAccessToken } from "../google-cloud/google-access-token";
import { CloudTasksQueuePublisher } from "./cloud-tasks-queue-publisher";
import { QueueMessageSendError, QueuePublisher } from "./queue-publisher";

const automationTaskDestination = Effect.gen(function* () {
  const queueId = yield* Config.option(
    Config.String("WORKSPACE_AUTOMATION_TASKS_QUEUE_ID")
  );
  if (Option.isNone(queueId)) {
    return {};
  }

  const stage = yield* deploymentStageConfig;
  if (
    stage !== "preview" ||
    queueId.value !== "workspace-email-automation-unit-nightly"
  ) {
    return yield* new QueueMessageSendError({
      topic: "workspace-email-automation-unit",
    });
  }

  const workerUrl = yield* Config.NonEmptyString(
    "WORKSPACE_PREVIEW_WORKER_ORIGIN"
  );
  return { automationQueueId: queueId.value, workerUrl } as const;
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
      publication.topic === "workspace-email-automation-unit"
        ? yield* automationTaskDestination.pipe(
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
