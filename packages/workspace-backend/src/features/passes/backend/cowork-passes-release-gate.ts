import { Context } from "effect";
import type { IReleaseGate } from "../../feature-flags/backend/release-gate";

export class CoworkPassesReleaseGate extends Context.Service<
  CoworkPassesReleaseGate,
  IReleaseGate
>()("@deskohub-workspace/passes/CoworkPassesReleaseGate") {}
