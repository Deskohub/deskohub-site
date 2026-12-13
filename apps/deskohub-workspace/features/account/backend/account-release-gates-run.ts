// Registers the Next.js flag sources that the gate's `Live` decides over.
import "@/features/feature-flags/backend/workspace-feature-flag.service";

export {
  AccountAvatarReleaseGateForRun,
  PasskeyReleaseGateForRun,
  SavedPaymentMethodsReleaseGateForRun,
  SignInCodeReleaseGateForRun,
} from "@deskohub/workspace-backend/features/account/backend/account-release-gates-run";
