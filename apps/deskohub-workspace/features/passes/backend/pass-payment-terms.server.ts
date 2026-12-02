import "server-only";

import { passPaymentTerms } from "@deskohub/workspace-backend/features/passes/backend/pass-payment-terms";
import { Layer } from "effect";
import { CoworkUnlimitedAutoRenewalReleaseGateForRun } from "./cowork-unlimited-auto-renewal-release-gate";

export { passCheckoutTerms } from "@deskohub/workspace-backend/features/passes/backend/pass-payment-terms";

/**
 * The published documents, read when a step first needs a language's. The
 * gate binding resolves on each read, as module mocks replace it after load.
 */
export const PassPaymentTermsLive = passPaymentTerms(
  Layer.suspend(() => CoworkUnlimitedAutoRenewalReleaseGateForRun)
);
