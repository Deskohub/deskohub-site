import { Config, Effect, Layer } from "effect";
import { MetadataServerGoogleAccessToken } from "../google-cloud/google-access-token";
import { CloudTasksQueuePublisher } from "./cloud-tasks-queue-publisher";
import { QueueMessageSendError, QueuePublisher } from "./queue-publisher";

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
    return yield* Effect.flatMap(QueuePublisher, (publisher) =>
      publisher.publish(publication)
    ).pipe(
      Effect.provide(
        CloudTasksQueuePublisher(settings).pipe(
          Layer.provide(MetadataServerGoogleAccessToken)
        )
      )
    );
  }),
});
