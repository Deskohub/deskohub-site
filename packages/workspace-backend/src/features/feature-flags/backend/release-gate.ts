import type { PostHogFeatureFlagKey } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { Data, type Effect, type Layer } from "effect";

/**
 * PostHog couldn't decide the gate's flags: they couldn't be classified or
 * evaluated, or PostHog left them out. Output that can be stored fails with
 * it, so a regeneration keeps the last good copy instead of a closed gate.
 */
export class ReleaseGateUnavailableError extends Data.TaggedError(
  "ReleaseGateUnavailableError"
)<{
  readonly flags: ReadonlyArray<string>;
  readonly message: string;
}> {}

export interface IReleaseGate {
  /**
   * Whether the gate is open, for output never stored: content after
   * `connection()`, Server Actions, route and API responses, and runs. Only
   * `true` opens it. A flag PostHog omits or can't evaluate keeps it closed
   * and is logged once as unavailable.
   */
  readonly isOpen: Effect.Effect<boolean>;
  /**
   * Whether the gate is open, for output that can be stored: a static shell,
   * metadata, a cached loader, or a list of published pages. Explicit
   * `false` closes it. A flag PostHog can't decide fails, logged once, so
   * the stored output keeps its last good version.
   */
  readonly decision: Effect.Effect<boolean, ReleaseGateUnavailableError>;
}

/** The class `ReleaseGate` declares for a feature's gate. */
export interface ReleaseGateClass<Self> {
  readonly flag: PostHogFeatureFlagKey;
  readonly isOpen: Effect.Effect<boolean, never, Self>;
  readonly decision: Effect.Effect<boolean, ReleaseGateUnavailableError, Self>;
  readonly Live: Layer.Layer<Self>;
  readonly fromDecision: (open: boolean) => Layer.Layer<Self>;
  readonly fromEvaluation: (
    isOpen: Effect.Effect<boolean>,
    decision?: Effect.Effect<boolean, ReleaseGateUnavailableError>
  ) => Layer.Layer<Self>;
}
