import { Cause, Effect, Exit, type Layer, ManagedRuntime } from "effect";
import { currentStandaloneObservability } from "./standalone-workspace-observability";

export { setStandaloneWorkspaceObservability } from "./standalone-workspace-observability";

let built:
  | {
      readonly observability: Layer.Layer<never>;
      readonly runtime: ManagedRuntime.ManagedRuntime<never, never>;
    }
  | undefined;

/**
 * The runtime over the observability the process currently sets, built on
 * the first run after each change, so a run before `instrumentation.ts` sets
 * Cloud Logging does not pin the default logger. A replaced runtime is never
 * disposed, as workers end without a shutdown hook.
 */
const standaloneRuntime = () => {
  const observability = currentStandaloneObservability();
  if (built?.observability !== observability) {
    built = { observability, runtime: ManagedRuntime.make(observability) };
  }
  return built.runtime;
};

/**
 * Runs a self-contained Effect outside any framework, logging and tracing
 * through the process's standalone observability. Resolves with its value and
 * rejects with the squashed cause of a failure or defect.
 */
export const runStandaloneWorkspaceEffect =
  (operation: string) =>
  async <A, E>(effect: Effect.Effect<A, E, never>): Promise<A> => {
    const exit = await standaloneRuntime().runPromiseExit(
      effect.pipe(Effect.annotateLogs({ boundary: "run", operation }))
    );
    if (Exit.isSuccess(exit)) return exit.value;
    throw Cause.squash(exit.cause);
  };
