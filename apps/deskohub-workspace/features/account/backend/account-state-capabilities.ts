import {
  type AccountReleaseLayers,
  accountStateCapabilitiesForRun as capabilitiesForRun,
  type AccountServiceLayers as ServiceLayers,
  type AccountStateLayers as StateLayers,
} from "@deskohub/workspace-backend/features/account/backend/account-state-capabilities";
import type { Layer } from "effect";
import {
  AccountAvatarReleaseGateForRun,
  PasskeyReleaseGateForRun,
} from "@/features/account/backend/account-release-gates-run";
import { CustomerAgentConnections } from "@/features/account/backend/auth/customer-agent-connections.service";
import { CustomerPasskeys } from "@/features/account/backend/auth/customer-passkeys.service";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";
import { CustomerAvatarService } from "@/features/account/backend/customer-avatar.service";
import { CustomerProfileService } from "@/features/account/backend/customer-profile.service";
import { ReferralService } from "@/features/referrals";
import { ReferralReleaseGateForRun } from "@/features/referrals/referral-release-gate-run";
import { ReferralSignupIntentRepository } from "@/features/referrals/signup-intent.repository";
import { ReviewAccounts } from "@/features/review-accounts";

export {
  type AccountReleaseLayers,
  type AccountStateCapabilities,
  accountStateCapabilities,
  replayBuildFailure,
  unavailableUntilUsed,
} from "@deskohub/workspace-backend/features/account/backend/account-state-capabilities";

type AvatarBuildError = Layer.Error<typeof CustomerAvatarService.Live>;
type ReferralBuildError = Layer.Error<typeof ReferralService.Live>;

/** The account state's layers, failing to build as the live layers can. */
export type AccountStateLayers = StateLayers<
  AvatarBuildError,
  ReferralBuildError
>;

/** The account services' layers, failing to build as the live layers can. */
export type AccountServiceLayers = ServiceLayers<
  AvatarBuildError,
  ReferralBuildError
>;

/** The account services' live layers. */
export const liveAccountServiceLayers: AccountServiceLayers = {
  authentication: CustomerAuthentication.Default,
  currentAccount: CurrentCustomerAccount.ForProvidedAuthentication,
  profile: CustomerProfileService.ForProvidedAuthentication,
  avatar: CustomerAvatarService.Live,
  passkeys: CustomerPasskeys.Default,
  assistants: CustomerAgentConnections.Default,
  reviewAccounts: ReviewAccounts.Live,
  referrals: ReferralService.Live,
  signupIntents: ReferralSignupIntentRepository.Live,
};

/**
 * The account release gates for a request served outside Next.js, such as
 * the customer HTTP API: each decided once per build, without React `cache`
 * or a nested runner. Build them once per request.
 */
export const runAccountReleaseLayers: AccountReleaseLayers = {
  referralRelease: ReferralReleaseGateForRun,
  passkeyRelease: PasskeyReleaseGateForRun,
  avatarRelease: AccountAvatarReleaseGateForRun,
};

/**
 * The account state's capabilities for one request served outside Next.js,
 * over the live account services and run release gates unless the caller
 * supplies its own.
 */
export const accountStateCapabilitiesForRun = (
  request: Parameters<typeof capabilitiesForRun>[0],
  services: AccountServiceLayers = liveAccountServiceLayers,
  releases: AccountReleaseLayers = runAccountReleaseLayers
) => capabilitiesForRun(request, services, releases);
