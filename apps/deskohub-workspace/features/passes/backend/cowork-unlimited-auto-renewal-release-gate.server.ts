import "server-only";

import { releaseGateForRequest } from "@/features/feature-flags/backend/release-gate.server";
import { CoworkUnlimitedAutoRenewalReleaseGate } from "./cowork-unlimited-auto-renewal-release-gate";

const coworkUnlimitedAutoRenewalRequest = releaseGateForRequest(
  CoworkUnlimitedAutoRenewalReleaseGate,
  {
    operation: "passes.cowork-unlimited-auto-renewal-enabled",
    whenRunFails: "close",
    failureCode: "passes.cowork-unlimited-auto-renewal-release-gate",
  }
);

export const isCoworkUnlimitedAutoRenewalEnabled =
  coworkUnlimitedAutoRenewalRequest.decision;
export const isCoworkUnlimitedAutoRenewalOpenAfterConnection =
  coworkUnlimitedAutoRenewalRequest.isOpen;
export const CoworkUnlimitedAutoRenewalReleaseGateRequest =
  coworkUnlimitedAutoRenewalRequest.layer;
