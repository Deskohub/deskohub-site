import type { AccountReferralOverviewLoad } from "@deskohub/workspace-backend/features/account/backend/account-state";
import { makeAccountStateLoaders } from "@deskohub/workspace-backend/features/account/backend/account-state";
import { avatarUploadsDirectly } from "./avatar-transport.server";
import { accountReferralOverview } from "./current-referral-overview";

export type { CustomerAccountStateWithHistory } from "@deskohub/workspace-backend/features/account/backend/account-state";

/**
 * The account state's loaders, uploading avatars directly where this
 * deployment's transport does, with referral overviews from
 * `referralOverview`: linked to this deployment's own origin by default.
 */
export const accountStateLoaders = (
  referralOverview: AccountReferralOverviewLoad = accountReferralOverview
) => makeAccountStateLoaders({ avatarUploadsDirectly, referralOverview });

export const { loadAccountState, loadAccountStateWithHistory } =
  accountStateLoaders();
