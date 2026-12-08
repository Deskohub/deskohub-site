import { WorkspaceLoggerLive } from "@deskohub/workspace-telemetry/censorship";
import { Effect, Layer } from "effect";
import { WorkspaceClockLive } from "./observability/workspace-clock";

/**
 * The process's observability for standalone runs, kept on `globalThis`
 * under this key so every module instance Next.js loads uses it. Scripts
 * that use the runner read no Workspace configuration, so the runner never
 * does either: `instrumentation.ts` sets the container's Cloud Logging
 * observability here before the server takes its first request
 * (`setStandaloneWorkspaceObservability`), and the censoring logfmt logger
 * serves everywhere else.
 */
const standaloneObservabilityKey = Symbol.for(
  "@deskohub-workspace/standalone-observability"
);

// Only this module writes the slot, so the annotation checks those writes;
// it trusts, rather than verifies, a value another module instance stored.
type GlobalWithStandaloneObservability = typeof globalThis & {
  [standaloneObservabilityKey]?: Layer.Layer<never>;
};

/** Makes later standalone runs of the process log and trace through `layer`. */
export const setStandaloneWorkspaceObservability = (
  layer: Layer.Layer<never>
): void => {
  const processGlobals: GlobalWithStandaloneObservability = globalThis;
  processGlobals[standaloneObservabilityKey] = layer;
};

const defaultStandaloneObservability: Layer.Layer<never> = Layer.merge(
  WorkspaceLoggerLive,
  WorkspaceClockLive
);

/**
 * The observability the process set, or the censoring logfmt logger: the
 * same layer until the process sets another.
 */
export const currentStandaloneObservability = (): Layer.Layer<never> => {
  const processGlobals: GlobalWithStandaloneObservability = globalThis;
  return (
    processGlobals[standaloneObservabilityKey] ?? defaultStandaloneObservability
  );
};

/** The observability the process set, or the censoring logfmt logger. */
export const StandaloneObservabilityLive: Layer.Layer<never> = Layer.unwrap(
  Effect.sync(currentStandaloneObservability)
);
