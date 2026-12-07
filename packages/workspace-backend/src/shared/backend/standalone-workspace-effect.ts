import { Cause, Effect, Exit, ManagedRuntime } from "effect";
import { StandaloneObservabilityLive } from "./standalone-workspace-observability";

export { setStandaloneWorkspaceObservability } from "./standalone-workspace-observability";

/**
 * Built on first run and shared by every later run of the process. It is
 * never disposed: workers end without a shutdown hook.
 */
const runtime = ManagedRuntime.make(StandaloneObservabilityLive);

/**
 * Runs a self-contained Effect outside any framework, logging and tracing
 * through the process's standalone observability. Resolves with its value and
 * rejects with the squashed cause of a failure or defect.
 */
export const runStandaloneWorkspaceEffect =
  (operation: string) =>
  async <A, E>(effect: Effect.Effect<A, E, never>): Promise<A> => {
    const exit = await runtime.runPromiseExit(
      effect.pipe(Effect.annotateLogs({ boundary: "run", operation }))
    );
    if (Exit.isSuccess(exit)) return exit.value;
    throw Cause.squash(exit.cause);
  };
