import { WorkspaceClockLive } from "@deskohub/workspace-backend/shared/backend/observability/workspace-clock";
import { setStandaloneWorkspaceObservability } from "@deskohub/workspace-backend/shared/backend/standalone-workspace-observability";
import { WorkspaceContainerTelemetryLive } from "@deskohub/workspace-telemetry";
import { Effect, Layer, Logger, References, Tracer } from "effect";

/**
 * The container's telemetry, which work that runs outside a request, such as
 * a feature flag refresh or analytics delivery, logs and traces through too.
 */
export const WorkspaceServerTelemetryLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const loggers = yield* Logger.CurrentLoggers;
    const minimumLogLevel = yield* References.MinimumLogLevel;
    const tracer = yield* Effect.tracer;
    setStandaloneWorkspaceObservability(
      Layer.mergeAll(
        Layer.succeed(Logger.CurrentLoggers, loggers),
        Layer.succeed(References.MinimumLogLevel, minimumLogLevel),
        Layer.succeed(Tracer.Tracer, tracer),
        WorkspaceClockLive
      )
    );
  })
).pipe(Layer.provideMerge(WorkspaceContainerTelemetryLive));
