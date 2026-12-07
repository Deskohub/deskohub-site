import { NextEffect } from "@deskohub/next-effect";
import { StandaloneObservabilityLive } from "@deskohub/workspace-backend/shared/backend/standalone-workspace-observability";
import { Effect } from "effect";

export { setStandaloneWorkspaceObservability } from "@deskohub/workspace-backend/shared/backend/standalone-workspace-observability";

const runtime = NextEffect.make({ layer: StandaloneObservabilityLive });

export const runStandaloneWorkspaceEffect = (operation: string) =>
  function runEffect<A, E>(effect: Effect.Effect<A, E, never>) {
    return runtime.run(
      effect.pipe(
        Effect.annotateLogs({
          boundary: "run",
          operation,
        })
      )
    );
  };
