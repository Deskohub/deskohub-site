// Registers the Next.js flag sources that the gate's `Live` decides over.
import "@/features/feature-flags/backend/workspace-feature-flag.service";

export {
  ReferralReleaseGate,
  referralReleaseRunPolicy,
} from "@deskohub/workspace-backend/features/referrals/referral-release-gate";
