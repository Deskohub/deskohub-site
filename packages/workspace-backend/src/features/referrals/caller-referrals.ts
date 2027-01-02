import { Effect, Layer } from "effect";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { decideReleaseForCaller } from "../account/auth/caller-release";
import { rpcCurrentCustomerAccount } from "../account/backend/rpc-current-customer-account";
import { checkoutReferralService } from "../checkout/checkout-discount-runtime";
import { ReferralRelease } from "./referral.service";
import { ReferralReleaseGate } from "./referral-release-gate";
import { ReferralReleaseGateForRun } from "./referral-release-gate-run";

/** The caller and referral service share a single release decision for this request. */
const referralRelease = Layer.unwrap(
  Effect.map(
    decideReleaseForCaller(
      ReferralReleaseGate.isOpen.pipe(Effect.provide(ReferralReleaseGateForRun))
    ),
    (open) =>
      Layer.merge(
        ReferralReleaseGate.fromDecision(open),
        Layer.succeed(ReferralRelease, Effect.succeed(open))
      )
  )
);

export const callerReferrals = Layer.merge(
  rpcCurrentCustomerAccount,
  checkoutReferralService.pipe(Layer.provide(ContainerDotypos))
).pipe(Layer.provideMerge(referralRelease));
