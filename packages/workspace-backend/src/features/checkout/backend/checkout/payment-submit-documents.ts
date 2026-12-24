import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import { Context, type Effect } from "effect";
import { makePaymentSubmitLegalEvidence } from "./payment-submit-evidence";

/** A published document a payment submission accepts, at its current version. */
export type PaymentSubmitDocument = {
  readonly path: string;
  readonly hash: string;
};

/** The terms and operating rules a payment submission accepts in one locale. */
export type PaymentSubmitDocumentSet = {
  readonly termsAndConditions: PaymentSubmitDocument;
  readonly operatingRules: PaymentSubmitDocument;
  /** Whether the terms in this locale cover automatic Unlimited renewal. */
  readonly unlimitedAutoRenewalOffered: boolean;
};

/**
 * The current payment-submit documents. The legal content lives with the
 * Workspace site, so its caller supplies them per locale.
 */
export class PaymentSubmitDocuments extends Context.Service<
  PaymentSubmitDocuments,
  {
    readonly forLocale: (
      locale: SupportedLocale
    ) => Effect.Effect<PaymentSubmitDocumentSet>;
  }
>()("@deskohub-workspace/checkout/PaymentSubmitDocuments") {}

/** The terms and operating rules alone, as a payment records them. */
export type AcceptedPaymentDocuments = Pick<
  PaymentSubmitDocumentSet,
  "termsAndConditions" | "operatingRules"
>;

/** The documents a payment shows for acceptance: the terms, then the rules. */
export const listPaymentSubmitDocuments = ({
  termsAndConditions,
  operatingRules,
}: AcceptedPaymentDocuments) => [
  {
    key: "terms-and-conditions" as const,
    path: termsAndConditions.path,
    hash: termsAndConditions.hash,
    hashAlgorithm: "sha256" as const,
  },
  {
    key: "operating-rules" as const,
    path: operatingRules.path,
    hash: operatingRules.hash,
    hashAlgorithm: "sha256" as const,
  },
];

export type ListedPaymentSubmitDocument = ReturnType<
  typeof listPaymentSubmitDocuments
>[number];

/**
 * Whether a client accepted exactly the current terms and operating rules. A
 * client that showed an older version, or left one out, shows them again.
 */
export const isCurrentPaymentSubmitAcceptance = (
  documents: AcceptedPaymentDocuments,
  acceptedDocuments: ReadonlyArray<{
    readonly key: string;
    readonly hash: string;
  }>
) => {
  const current = listPaymentSubmitDocuments(documents);
  const accepted = new Map(
    acceptedDocuments.map(({ key, hash }) => [key, hash])
  );
  return (
    acceptedDocuments.length === current.length &&
    accepted.size === current.length &&
    current.every(({ key, hash }) => accepted.get(key) === hash)
  );
};

/** The evidence a payment submission records for the supplied documents. */
export const makePaymentSubmitDocumentEvidence = (
  documents: AcceptedPaymentDocuments,
  input: Omit<
    Parameters<typeof makePaymentSubmitLegalEvidence>[0],
    "termsAndConditions" | "operatingRules"
  >
) =>
  makePaymentSubmitLegalEvidence({
    ...input,
    termsAndConditions: {
      ...documents.termsAndConditions,
      hashAlgorithm: "sha256",
    },
    operatingRules: { ...documents.operatingRules, hashAlgorithm: "sha256" },
  });
