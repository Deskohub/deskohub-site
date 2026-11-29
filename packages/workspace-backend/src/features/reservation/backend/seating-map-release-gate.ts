import { Context } from "effect";
import type { IReleaseGate } from "../../feature-flags/backend/release-gate";

/** `seating_map`: table assignment from the seating map. */
export class SeatingMapReleaseGate extends Context.Service<
  SeatingMapReleaseGate,
  IReleaseGate
>()("@deskohub-workspace/reservation/SeatingMapReleaseGate") {}
