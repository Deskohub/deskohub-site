import type { CoworkStay } from "@deskohub/workspace-domain/features/reservation/cowork-stay";
import { Context, Data, Effect } from "effect";
import type { IReleaseGate } from "../../feature-flags/backend/release-gate";
export class OvernightStayReleaseGate extends Context.Service<
  OvernightStayReleaseGate,
  IReleaseGate
>()("@deskohub-workspace/reservation/OvernightStayReleaseGate") {
  static readonly isOpen = Effect.flatMap(this, (gate) => gate.isOpen);
}

/** A booking asked for an overnight stay while the release gate is closed. */
class OvernightStayUnavailableError extends Data.TaggedError(
  "OvernightStayUnavailableError"
)<{
  readonly message: string;
}> {}

/**
 * Fails a booking request that carries an overnight stay while the gate is
 * closed. A day stay, or no stay, never reads the gate.
 */
export const ensureCoworkStayOffered = Effect.fn("ensureCoworkStayOffered")(
  function* (stay: CoworkStay | undefined) {
    if (stay !== "overnight") return;
    if (yield* OvernightStayReleaseGate.isOpen) return;
    return yield* new OvernightStayUnavailableError({
      message: "Overnight stays are not offered.",
    });
  }
);
