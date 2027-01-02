import "server-only";

import {
  BackendUnavailable,
  layerWorkspaceRpcProtocol,
} from "@deskohub/workspace-rpc";
import { Config, Data, Effect, Layer, Option, Redacted } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";

const nonProductionStages = new Set(["development", "preview"]);

const optionalSetting = (name: string) =>
  Config.String(name).pipe(Config.withDefault(""));

/**
 * Whether this deployment serves its own backend: no API origin is
 * configured, every stage it names is outside production, and it isn't a
 * container, which always has an API beside it. An origin it can't use is
 * refused by the transport, never replaced.
 */
export const servesBackendInProcess = Config.all({
  origin: Config.option(Config.String("WORKSPACE_API_ORIGIN")),
  vercelStage: optionalSetting("VERCEL_ENV"),
  deploymentStage: optionalSetting("WORKSPACE_DEPLOYMENT_STAGE"),
  host: optionalSetting("WORKSPACE_RUNTIME_HOST"),
}).pipe(
  Effect.map(({ origin, vercelStage, deploymentStage, host }) => {
    const stages = [vercelStage, deploymentStage].filter(
      (stage) => stage !== ""
    );
    return (
      Option.isNone(origin) &&
      host !== "container" &&
      stages.length > 0 &&
      stages.every((stage) => nonProductionStages.has(stage))
    );
  }),
  Effect.orElseSucceed(() => false)
);

/** The RPC transport over a handler in this process instead of the network. */
export const layerInProcessRpcProtocol = (
  serve: (request: Request) => Promise<Response>
) => {
  const fetch = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) =>
      serve(new Request(input, init)),
    { preconnect: () => undefined }
  );
  const http = Layer.effect(
    HttpClient.HttpClient,
    Effect.map(
      HttpClient.HttpClient,
      HttpClient.transformResponse(
        Effect.provideService(FetchHttpClient.Fetch, fetch)
      )
    )
  ).pipe(Layer.provide(FetchHttpClient.layer));
  return layerWorkspaceRpcProtocol({
    url: "http://in-process.invalid",
    authorization: Effect.succeed(Redacted.make("in-process")),
    invalidateAuthorization: () => Effect.void,
  }).pipe(Layer.provide(http));
};

class InProcessBackendNotStarted extends Data.TaggedError(
  "InProcessBackendNotStarted"
)<{ readonly cause: unknown }> {}

/**
 * The backend this process serves, started on first use. A build that
 * excludes it, or a backend that can't start, is unavailable.
 */
export const inProcessRpcProtocol = Layer.unwrap(
  Effect.tryPromise({
    try: async () => {
      const { startInProcessWorkspaceBackend } = await import(
        "@/shared/rpc/in-process-workspace-backend.server"
      );
      // Undefined where the build replaced the module.
      return startInProcessWorkspaceBackend?.();
    },
    catch: (cause) => new InProcessBackendNotStarted({ cause }),
  }).pipe(
    Effect.tapError(({ cause }) =>
      Effect.logError("The in-process Workspace backend could not start", {
        cause,
      })
    ),
    Effect.flatMap((serve) =>
      serve === undefined
        ? Effect.fail(new BackendUnavailable({ reason: "authorization" }))
        : Effect.succeed(layerInProcessRpcProtocol(serve))
    ),
    Effect.catchTag("InProcessBackendNotStarted", () =>
      Effect.fail(new BackendUnavailable({ reason: "protocol" }))
    )
  )
);
