import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import {
  type LegalEvidenceMap,
  legalEvidenceMapSchema,
  paymentSubmitLegalEvidenceSource,
} from "@deskohub/workspace-domain/features/checkout/legal-evidence";
import { Schema } from "effect";

const decodeLegalEvidenceMap = Schema.decodeUnknownSync(
  legalEvidenceMapSchema,
  { onExcessProperty: "error" }
);
type Document = {
  readonly path: string;
  readonly hash: string;
  readonly hashAlgorithm: "sha256";
};

export const makePaymentSubmitLegalEvidence = (input: {
  readonly locale: Locale;
  readonly acceptedAt: string;
  /**
   * Whether checkout required, and so received, the customer's
   * early-performance consent. Checkout makes that decision; the terms record
   * only carries it.
   */
  readonly earlyPerformanceConsent: boolean;
  /** The Entry pack checkout also asked the buyer to request immediate use. */
  readonly entryPackEarlyStartRequested?: true;
  readonly unlimitedPassEarlyStartRequested?: true;
  readonly termsAndConditions: Document;
  readonly operatingRules: Document;
}): LegalEvidenceMap => {
  const { termsAndConditions, operatingRules } = input;

  return decodeLegalEvidenceMap({
    [termsAndConditions.hash]: {
      documentKey: "termsAndConditions",
      documentHash: termsAndConditions.hash,
      accepted: true,
      acceptedAt: input.acceptedAt,
      locale: input.locale,
      source: paymentSubmitLegalEvidenceSource,
      document: termsAndConditions,
      acknowledgements: input.earlyPerformanceConsent
        ? {
            earlyPerformanceConsent: true,
            ...(input.entryPackEarlyStartRequested && {
              entryPackEarlyStartRequested: true,
            }),
            ...(input.unlimitedPassEarlyStartRequested && {
              unlimitedPassEarlyStartRequested: true,
            }),
          }
        : undefined,
    },
    [operatingRules.hash]: {
      documentKey: "operatingRules",
      documentHash: operatingRules.hash,
      accepted: true,
      acceptedAt: input.acceptedAt,
      locale: input.locale,
      source: paymentSubmitLegalEvidenceSource,
      document: operatingRules,
    },
  });
};
