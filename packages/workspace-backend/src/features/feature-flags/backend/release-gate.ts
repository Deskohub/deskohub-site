import { Data, type Effect } from "effect";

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
