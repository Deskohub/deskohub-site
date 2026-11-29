import { Context, Effect } from "effect";
import type { IReleaseGate } from "../feature-flags/backend/release-gate";
export class ReferralReleaseGate extends Context.Service<
  ReferralReleaseGate,
  IReleaseGate
>()("@deskohub-workspace/referrals/ReferralReleaseGate") {
  static readonly isOpen = Effect.flatMap(this, (gate) => gate.isOpen);
}
