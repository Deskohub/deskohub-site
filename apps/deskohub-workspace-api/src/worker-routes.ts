import {
  authenticateGoogleInvoker,
  GoogleIdentityKeys,
} from "@deskohub/google-oidc";
import { withoutRecoveryWake } from "@deskohub/workspace-backend/db/recovery-wake";
import { deliverCloudTask } from "@deskohub/workspace-backend/shared/backend/queue/cloud-tasks-delivery";
import type { QueueConsumer } from "@deskohub/workspace-backend/shared/backend/queue/queue-consumer";
import type { WorkspaceQueueTopic } from "@deskohub/workspace-backend/shared/backend/queue/workspace-queue-topics";
import { Config, Effect, Layer, Option } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

/** The Google identity a worker accepts, read from `audience` and `email`. */
const invokerConfig = (audience: string, email: string) =>
  Config.all({
    audience: Config.option(Config.String(audience)),
    email: Config.option(Config.String(email)),
  }).pipe(
    Config.map((config) =>
      Option.isSome(config.audience) && Option.isSome(config.email)
        ? { audience: config.audience.value, email: config.email.value }
        : undefined
    )
  );

const schedulerInvoker = invokerConfig(
  "WORKSPACE_SCHEDULER_AUDIENCE",
  "WORKSPACE_SCHEDULER_INVOKER_EMAIL"
);

const tasksInvoker = invokerConfig(
  "WORKSPACE_TASKS_AUDIENCE",
  "WORKSPACE_TASKS_INVOKER_EMAIL"
);

/**
 * A worker route that serves `handle` only for requests carrying the Google
 * ID token of the invoker `invoker` names. The invoker and the Google key set
 * are resolved when the route is mounted; anything `handle` needs beyond the
 * request is built per request, so a worker starts without provider config.
 * A failure of `handle` is logged and answered with a bodiless 500.
 */
const authenticatedWorkerRoute = <E>(
  method: "GET" | "POST",
  path: `/${string}`,
  invoker: Config.Config<{ audience: string; email: string } | undefined>,
  failureMessage: string,
  handle: (
    request: Request
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E>
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const settings = yield* invoker;
      const keys = yield* GoogleIdentityKeys;
      return HttpRouter.add(
        method,
        path,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const webRequest = yield* HttpServerRequest.toWeb(request);
          const auth = yield* authenticateGoogleInvoker(
            webRequest,
            settings
          ).pipe(
            Effect.provideService(GoogleIdentityKeys, keys),
            Effect.result
          );
          if (auth._tag === "Failure") {
            return HttpServerResponse.empty({ status: auth.failure.status });
          }
          return yield* handle(webRequest);
        }).pipe(
          Effect.tapCause((cause) => Effect.logError(failureMessage, cause)),
          Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 500 }))
        )
      );
    })
  );

/**
 * A Cloud Scheduler cron route: for the scheduler invoker, it runs `run` on
 * the input `input` builds at request time and answers with the run's JSON
 * result.
 */
interface CronOptions<I, A, E> {
  readonly path: `/api/cron/${string}`;
  readonly failureMessage: string;
  readonly input: () => I;
  readonly run: (input: I) => Effect.Effect<A, E>;
}

/** The cron and recovery wake run the same operation, with fresh input. */
export const defineSweep = <I, A, E>(options: CronOptions<I, A, E>) => ({
  ...options,
  runSweep: Effect.suspend(() => options.run(options.input())),
});

export const schedulerCronRoute = <I, A, E>(options: CronOptions<I, A, E>) =>
  authenticatedWorkerRoute(
    "GET",
    options.path,
    schedulerInvoker,
    options.failureMessage,
    () =>
      Effect.gen(function* () {
        const input = options.input();
        yield* Effect.logInfo("Cron job started").pipe(
          Effect.annotateLogs({ input })
        );
        const result = yield* options.run(input).pipe(withoutRecoveryWake);
        yield* Effect.logInfo("Cron job completed").pipe(
          Effect.annotateLogs({ input, result })
        );
        return HttpServerResponse.jsonUnsafe(result);
      })
  );

/**
 * A Cloud Tasks queue route: for the tasks invoker, it delivers the task to
 * `consume` and maps the outcome to Cloud Tasks' acknowledge or retry status.
 * Task headers are logged only after the request is authenticated.
 */
export const tasksQueueRoute = (options: {
  readonly path: `/api/queues/${string}`;
  readonly topic: WorkspaceQueueTopic;
  readonly consume: QueueConsumer<never>;
  readonly preview: boolean;
}) =>
  authenticatedWorkerRoute(
    "POST",
    options.path,
    tasksInvoker,
    "Cloud Tasks queue delivery failed",
    (request) =>
      deliverCloudTask(
        request,
        options.topic,
        options.consume,
        options.preview ? "preview" : "durable"
      ).pipe(Effect.map(HttpServerResponse.fromWeb))
  );
