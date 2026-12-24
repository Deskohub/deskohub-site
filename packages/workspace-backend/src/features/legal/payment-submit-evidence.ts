import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { getLegalDocumentPath } from "@deskohub/workspace-domain/features/legal/legal-document-path";
import {
  getLegalDocumentVersion,
  type LegalDocumentVersionOptions,
} from "@deskohub/workspace-domain/features/legal/legal-document-version";
import {
  type LegalDocumentKey,
  legalDocumentHashAlgorithm,
} from "@deskohub/workspace-domain/features/legal/legal-document-versions";
import { makePaymentSubmitLegalEvidence } from "../checkout/backend/checkout/payment-submit-evidence";

/** The documents a customer accepts when they submit a payment. */
const paymentSubmitLegalDocumentKeys = [
  "terms-and-conditions",
  "operating-rules",
] as const satisfies ReadonlyArray<LegalDocumentKey>;

type PaymentSubmitLegalDocumentKey =
  (typeof paymentSubmitLegalDocumentKeys)[number];

/** A published document a payment submission accepts, at its current version. */
export type PaymentSubmitLegalDocument = {
  readonly key: PaymentSubmitLegalDocumentKey;
  readonly path: string;
  readonly hash: string;
  readonly hashAlgorithm: typeof legalDocumentHashAlgorithm;
};

const getAcceptedDocument = (
  locale: Locale,
  documentKey: PaymentSubmitLegalDocumentKey,
  options?: LegalDocumentVersionOptions
): Omit<PaymentSubmitLegalDocument, "key"> => ({
  path: getLegalDocumentPath(locale, documentKey),
  hash: getLegalDocumentVersion(locale, documentKey, options),
  hashAlgorithm: legalDocumentHashAlgorithm,
});

/**
 * The documents a payment submission accepts in `locale`, at the versions its
 * evidence records: the terms and conditions, then the operating rules.
 */
export const getPaymentSubmitLegalDocuments = (
  locale: Locale,
  options?: LegalDocumentVersionOptions
): ReadonlyArray<PaymentSubmitLegalDocument> =>
  paymentSubmitLegalDocumentKeys.map((key) => ({
    key,
    ...getAcceptedDocument(locale, key, options),
  }));

/**
 * Whether a client accepted exactly the documents a payment submission in
 * `locale` records, each at its current version. A client that showed an
 * older version, or left a document out, has to show them again.
 */
export const isCurrentPaymentSubmitLegalAcceptance = (
  locale: Locale,
  acceptedDocuments: ReadonlyArray<{
    readonly key: string;
    readonly hash: string;
  }>,
  options?: LegalDocumentVersionOptions
): boolean => {
  const current = getPaymentSubmitLegalDocuments(locale, options);
  const accepted = new Map(
    acceptedDocuments.map(({ key, hash }) => [key, hash])
  );

  return (
    acceptedDocuments.length === current.length &&
    accepted.size === current.length &&
    current.every(({ key, hash }) => accepted.get(key) === hash)
  );
};

/**
 * The legal evidence a payment submission records: acceptance of the terms
 * and conditions and of the operating rules. Each record keeps the
 * `document_key` value already stored in `legal_evidence_events`, which is
 * camelCase while the documents' own keys are kebab-case.
 */
export const getPaymentSubmitLegalEvidence = (
  input: Omit<
    Parameters<typeof makePaymentSubmitLegalEvidence>[0],
    "termsAndConditions" | "operatingRules"
  >,
  options?: LegalDocumentVersionOptions
) =>
  makePaymentSubmitLegalEvidence({
    ...input,
    termsAndConditions: getAcceptedDocument(
      input.locale,
      "terms-and-conditions",
      options
    ),
    operatingRules: getAcceptedDocument(
      input.locale,
      "operating-rules",
      options
    ),
  });
