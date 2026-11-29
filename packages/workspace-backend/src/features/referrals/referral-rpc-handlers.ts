import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import { CurrentCustomerSession } from "@deskohub/workspace-customer-api";
import {
  ReferralNoticeAccessRefused,
  ReferralsRpcs,
  ReferralsUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Schema } from "effect";
import { collectCacheInvalidation } from "../../shared/cache-invalidation";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { accountReferralSummary } from "../account/backend/current-referral-summary";
import { rpcCurrentCustomerAccount } from "../account/backend/rpc-current-customer-account";
import { acknowledgeCurrentSignupReferral } from "../account/backend/signup-referral";
import { checkoutReferralService } from "../checkout/checkout-discount-runtime";
import { ReferralRelease } from "./referral.service";
import { ReferralReleaseGate } from "./referral-release-gate";
import { ReferralSignupIntentRepository } from "./signup-intent.repository";

const referralGate = (released: boolean) => {
  const decision = Effect.succeed(released);
  return Layer.succeed(ReferralReleaseGate, { isOpen: decision, decision });
};

const referralMutation = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  collectCacheInvalidation(effect).pipe(
    Effect.mapError(() => new ReferralsUnavailable())
  );

export const ReferralRpcHandlers = ReferralsRpcs.toLayer(
  ReferralsRpcs.of({
    "Referrals.accountSummary": Effect.fnUntraced(function* ({
      released,
      accountId,
      dotyposCustomerId,
    }) {
      const session = yield* CurrentCustomerSession;
      if (!released || session.accountId !== accountId) {
        return yield* new ReferralsUnavailable();
      }
      const expectedCustomerId = yield* Schema.decodeUnknownEffect(
        DotyposCustomerIdSchema
      )(dotyposCustomerId).pipe(
        Effect.mapError(() => new ReferralsUnavailable())
      );
      return yield* referralMutation(
        accountReferralSummary({
          accountId: session.accountId,
          dotyposCustomerId: expectedCustomerId,
        }).pipe(
          Effect.provide(
            checkoutReferralService.pipe(
              Layer.provide(
                Layer.succeed(ReferralRelease, Effect.succeed(released))
              ),
              Layer.provide(ContainerDotypos)
            )
          )
        )
      );
    }),
    "Referrals.acknowledgeSignupNotice": ({ released }) =>
      collectCacheInvalidation(
        acknowledgeCurrentSignupReferral().pipe(
          Effect.provide(
            Layer.mergeAll(
              rpcCurrentCustomerAccount,
              ReferralSignupIntentRepository.Default,
              referralGate(released)
            )
          ),
          Effect.mapError((error) => {
            if (error._tag !== "CustomerAccountAccessError") {
              return new ReferralsUnavailable();
            }
            if (error.reason === "unauthenticated") {
              return new ReferralNoticeAccessRefused({
                reason: "unauthenticated",
              });
            }
            if (
              error.reason === "link-required" &&
              error.linkReason === "deletion-requested"
            ) {
              return new ReferralNoticeAccessRefused({
                reason: "deletion-pending",
              });
            }
            return new ReferralNoticeAccessRefused({ reason: "profile-error" });
          })
        )
      ),
  })
);
