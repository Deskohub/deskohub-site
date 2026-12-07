import { Effect } from "effect";
import { ReferralService } from "../../referrals/referral.service";
import { ReferralReleaseGate } from "../../referrals/referral-release-gate";
import type { LinkedCustomerAccount } from "../customer-account";
import { requireAccountFeature } from "./account-feature-withheld";
import { requireLinkedCustomerAccount } from "./linked-customer-account";

export const accountReferralSummary = (account: LinkedCustomerAccount) =>
  Effect.flatMap(ReferralService, (service) =>
    service.getAccountSummary({
      customerAccountId: account.accountId,
      dotyposCustomerId: account.dotyposCustomerId,
    })
  );

export const currentReferralSummary = Effect.fn(
  "account.currentReferralSummary"
)(function* () {
  yield* requireAccountFeature("referrals", ReferralReleaseGate.isOpen);
  const account = yield* requireLinkedCustomerAccount;
  return yield* accountReferralSummary(account);
});
