import "server-only";
import { Effect } from "effect";
import { listPublishedPaymentDocuments } from "@/features/legal/published-payment-documents.server";
import {
  CoworkUnlimitedAutoRenewalReleaseGate,
  CoworkUnlimitedAutoRenewalReleaseGateForRun,
} from "./cowork-unlimited-auto-renewal-release-gate";

/**
 * The documents every backend step reads: the ones this website shows, which
 * the buyer accepts. The backend decides what it may offer under them.
 */
export const passCheckoutDocuments =
  CoworkUnlimitedAutoRenewalReleaseGate.isOpen.pipe(
    Effect.provide(CoworkUnlimitedAutoRenewalReleaseGateForRun),
    Effect.map((unlimitedAutoRenewalEnabled) => ({
      terms: listPublishedPaymentDocuments(unlimitedAutoRenewalEnabled).map(
        ({ locale, termsAndConditions, operatingRules }) => ({
          locale,
          termsAndConditions,
          operatingRules,
        })
      ),
    }))
  );
