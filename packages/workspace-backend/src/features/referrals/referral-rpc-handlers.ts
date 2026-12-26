import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import { CurrentCustomerSession } from "@deskohub/workspace-customer-api";
import {
  CustomerAccountAccessError,
  isCustomerAccountRefusal,
} from "@deskohub/workspace-domain/features/account/customer-account";
import {
  ReferralNoticeAccessRefused,
  ReferralsRpcs,
  ReferralsUnavailable,
} from "@deskohub/workspace-rpc";
import { Data, Effect, Layer, Schema } from "effect";
import { answerFailure } from "../../shared/answer-unavailable";
import { collectCacheInvalidation } from "../../shared/cache-invalidation";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { decideReleaseForCaller } from "../account/auth/caller-release";
import { AccountFeatureWithheldError } from "../account/backend/account-feature-withheld";
import { accountReferralSummary } from "../account/backend/current-referral-summary";
import { rpcCurrentCustomerAccount } from "../account/backend/rpc-current-customer-account";
import { acknowledgeCurrentSignupReferral } from "../account/backend/signup-referral";
import { checkoutReferralService } from "../checkout/checkout-discount-runtime";
import { ReferralError } from "./contracts";
import { ReferralRelease } from "./referral.service";
import { ReferralReleaseGate } from "./referral-release-gate";
import { ReferralReleaseGateForRun } from "./referral-release-gate-run";
import { ReferralSignupIntentRepository } from "./signup-intent.repository";

const referralsReleased = decideReleaseForCaller(
  ReferralReleaseGate.isOpen.pipe(Effect.provide(ReferralReleaseGateForRun))
);

/** Another account's summary, or referrals that aren't released. */
class ReferralSummaryWithheld extends Data.TaggedError(
  "ReferralSummaryWithheld"
) {}

const orSummaryUnavailable = answerFailure(
  () => new ReferralsUnavailable(),
  (error) =>
    error instanceof ReferralSummaryWithheld || error instanceof ReferralError
);

const orNoticeRefused = answerFailure(
  (error: { readonly _tag: string }) => {
    if (!(error instanceof CustomerAccountAccessError)) {
      return new ReferralsUnavailable();
    }
    if (error.reason === "unauthenticated") {
      return new ReferralNoticeAccessRefused({ reason: "unauthenticated" });
    }
    if (
      error.reason === "link-required" &&
      error.linkReason === "deletion-requested"
    ) {
      return new ReferralNoticeAccessRefused({ reason: "deletion-pending" });
    }
    return new ReferralNoticeAccessRefused({ reason: "profile-error" });
  },
  (error) =>
    error instanceof AccountFeatureWithheldError ||
    isCustomerAccountRefusal(error)
);

export const ReferralRpcHandlers = ReferralsRpcs.toLayer(
  ReferralsRpcs.of({
    "Referrals.accountSummary": Effect.fnUntraced(function* ({
      accountId,
      dotyposCustomerId,
    }) {
      const session = yield* CurrentCustomerSession;
      if (session.accountId !== accountId || !(yield* referralsReleased)) {
        return yield* new ReferralSummaryWithheld();
      }
      const expectedCustomerId = yield* Schema.decodeUnknownEffect(
        DotyposCustomerIdSchema
      )(dotyposCustomerId);
      return yield* collectCacheInvalidation(
        accountReferralSummary({
          accountId: session.accountId,
          dotyposCustomerId: expectedCustomerId,
        }).pipe(
          Effect.provide(
            checkoutReferralService.pipe(
              Layer.provide(
                Layer.succeed(ReferralRelease, Effect.succeed(true))
              ),
              Layer.provide(ContainerDotypos)
            )
          )
        )
      );
    }, orSummaryUnavailable),
    "Referrals.acknowledgeSignupNotice": () =>
      collectCacheInvalidation(
        acknowledgeCurrentSignupReferral().pipe(
          Effect.provide(
            Layer.mergeAll(
              rpcCurrentCustomerAccount,
              ReferralSignupIntentRepository.Default,
              Layer.unwrap(
                Effect.map(referralsReleased, ReferralReleaseGate.fromDecision)
              )
            )
          ),
          orNoticeRefused
        )
      ),
  })
);
