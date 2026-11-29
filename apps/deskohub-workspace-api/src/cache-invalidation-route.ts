import { authenticateGoogleInvoker } from "@deskohub/google-oidc";
import {
  cacheInvalidationMaxAttempts,
  deliverFrontendInvalidation,
} from "@deskohub/workspace-backend/shared/frontend-invalidation-delivery";
import { CacheInvalidationRequest } from "@deskohub/workspace-rpc/cache-tags";
import { Config, Effect, Option, Redacted, Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

const decodeRequest = Schema.decodeUnknownOption(CacheInvalidationRequest);

const settings = Config.all({
  origin: Config.option(
    Config.String("WORKSPACE_CACHE_INVALIDATION_FRONTEND_ORIGIN")
  ),
  bypass: Config.option(Config.Redacted("VERCEL_AUTOMATION_BYPASS_SECRET")),
  audience: Config.option(Config.String("WORKSPACE_TASKS_AUDIENCE")),
  email: Config.option(Config.String("WORKSPACE_TASKS_INVOKER_EMAIL")),
});

export const cacheInvalidationRoute = (preview: boolean) =>
  HttpRouter.add(
    "POST",
    "/api/queues/workspace/cache-invalidation",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const config = yield* settings;
      const webRequest = yield* HttpServerRequest.toWeb(request);
      const auth = yield* authenticateGoogleInvoker(
        webRequest,
        Option.isSome(config.audience) && Option.isSome(config.email)
          ? { audience: config.audience.value, email: config.email.value }
          : undefined
      ).pipe(Effect.result);
      if (auth._tag === "Failure") {
        return HttpServerResponse.empty({ status: auth.failure.status });
      }

      const body = yield* request.json.pipe(
        Effect.map(decodeRequest),
        Effect.orElseSucceed(() => Option.none())
      );
      if (Option.isNone(body)) {
        return HttpServerResponse.empty({ status: 204 });
      }
      return yield* deliverFrontendInvalidation(body.value, {
        origin: Option.getOrUndefined(config.origin),
        preview,
        bypass: Option.getOrUndefined(
          Option.map(config.bypass, Redacted.value)
        ),
      }).pipe(
        Effect.as(HttpServerResponse.empty({ status: 204 })),
        Effect.catch(() => {
          const retries = Number(
            request.headers["x-cloudtasks-taskretrycount"]
          );
          if (
            Number.isSafeInteger(retries) &&
            retries >= cacheInvalidationMaxAttempts - 1
          ) {
            return Effect.logError(
              "Cache invalidation delivery exhausted"
            ).pipe(
              Effect.annotateLogs({
                event: "cache_invalidation_exhausted",
                tags: body.value.tags,
              }),
              Effect.as(HttpServerResponse.empty({ status: 204 }))
            );
          }
          return Effect.succeed(HttpServerResponse.empty({ status: 500 }));
        })
      );
    }).pipe(
      Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 500 }))
    )
  );
