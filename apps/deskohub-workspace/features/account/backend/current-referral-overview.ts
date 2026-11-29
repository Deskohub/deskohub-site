import {
  accountReferralSummary,
  currentReferralSummary,
} from "@deskohub/workspace-backend/features/account/backend/current-referral-summary";
import {
  type ReferralAccountSummary,
  referralAccountOverview,
} from "@deskohub/workspace-domain/features/referrals/account-overview";
import { Effect } from "effect";
import type { LinkedCustomerAccount } from "@/features/account/customer-account";
import { getWorkspaceRuntimeCallbackOrigin } from "@/shared/backend/config/workspace-url.config";

export const formatReferralOverview = (summary: ReferralAccountSummary) =>
  getWorkspaceRuntimeCallbackOrigin.pipe(
    Effect.map((origin) => referralAccountOverview(summary, origin))
  );

export const accountReferralOverview = (account: LinkedCustomerAccount) =>
  accountReferralSummary(account).pipe(Effect.flatMap(formatReferralOverview));

export const currentReferralOverview = () =>
  currentReferralSummary().pipe(Effect.flatMap(formatReferralOverview));
