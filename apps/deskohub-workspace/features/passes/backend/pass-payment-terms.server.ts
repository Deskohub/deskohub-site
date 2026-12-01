import "server-only";

import { passPaymentTerms } from "@deskohub/workspace-backend/features/passes/backend/pass-payment-terms";
import { CoworkUnlimitedAutoRenewalReleaseGateForRun } from "./cowork-unlimited-auto-renewal-release-gate";

export { passCheckoutTerms } from "@deskohub/workspace-backend/features/passes/backend/pass-payment-terms";

/** The published documents, read when a step first needs a language's. */
export const PassPaymentTermsLive = passPaymentTerms(
  CoworkUnlimitedAutoRenewalReleaseGateForRun
);
