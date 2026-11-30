import {
  authenticateGoogleInvoker,
  GoogleIdentityKeys,
} from "@deskohub/google-oidc";
import { AuthCleanupService } from "@deskohub/workspace-backend/features/account/backend/auth/auth-cleanup.service";
import { Config, Effect, Layer, Option } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

const invokerSettings = Config.all({
  audience: Config.option(Config.String("WORKSPACE_SCHEDULER_AUDIENCE")),
  email: Config.option(Config.String("WORKSPACE_SCHEDULER_INVOKER_EMAIL")),
});

/**
 * The daily auth-schema sweep, invoked by the `workspace-auth-cleanup`
 * Cloud Scheduler job with a Google ID token for the scheduler invoker.
 * The invoker settings and Google key set are resolved when the route is
 * mounted. The cleanup layer is built per run, so the worker holds no
 * database pool between daily invocations.
 */
export const authCleanupRoute = (
  cleanup: Layer.Layer<AuthCleanupService> = AuthCleanupService.Live
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const config = yield* invokerSettings;
      const invoker =
        Option.isSome(config.audience) && Option.isSome(config.email)
          ? { audience: config.audience.value, email: config.email.value }
          : undefined;
      const keys = yield* GoogleIdentityKeys;
      return HttpRouter.add(
        "GET",
        "/api/cron/workspace/auth-cleanup",
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const webRequest = yield* HttpServerRequest.toWeb(request);
          const auth = yield* authenticateGoogleInvoker(
            webRequest,
            invoker
          ).pipe(
            Effect.provideService(GoogleIdentityKeys, keys),
            Effect.result
          );
          if (auth._tag === "Failure") {
            return HttpServerResponse.empty({ status: auth.failure.status });
          }

          const input = { now: new Date() };
          yield* Effect.logInfo("Cron job started").pipe(
            Effect.annotateLogs({ input })
          );
          const result = yield* Effect.flatMap(AuthCleanupService, (service) =>
            service.deleteExpiredRows(input)
          ).pipe(Effect.provide(cleanup));
          yield* Effect.logInfo("Cron job completed").pipe(
            Effect.annotateLogs({ input, result })
          );
          return HttpServerResponse.jsonUnsafe(result);
        }).pipe(
          Effect.tapCause((cause) =>
            Effect.logError("Customer account cleanup failed", cause)
          ),
          Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 500 }))
        )
      );
    })
  );
