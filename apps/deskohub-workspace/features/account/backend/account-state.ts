import { makeAccountStateLoaders } from "@deskohub/workspace-backend/features/account/backend/account-state";
import { avatarUploadsDirectly } from "./avatar-transport.server";
import { accountReferralOverview } from "./current-referral-overview";

export {
  AccountReferralOverviewLoader,
  type CustomerAccountState,
  type CustomerAccountStateWithHistory,
} from "@deskohub/workspace-backend/features/account/backend/account-state";

/**
 * The account state's loaders, uploading avatars directly where this
 * deployment's transport does and linking referrals to its own origin.
 */
export const { loadAccountState, loadAccountStateWithHistory } =
  makeAccountStateLoaders({
    avatarUploadsDirectly,
    referralOverview: accountReferralOverview,
  });
