import "server-only";

import {
  isCurrentPaymentSubmitAcceptance,
  listPaymentSubmitDocuments,
  PaymentSubmitDocuments,
} from "@deskohub/workspace-backend/features/checkout/backend/checkout/payment-submit-documents";
import { publishedPaymentDocuments } from "@deskohub/workspace-backend/features/legal/published-payment-documents";
import { Effect, Layer } from "effect";
import type { Locale } from "@/features/i18n";
import { CoworkUnlimitedAutoRenewalReleaseGateForRun } from "@/features/passes/backend/cowork-unlimited-auto-renewal-release-gate";

export { listPublishedPaymentDocuments } from "@deskohub/workspace-backend/features/legal/published-payment-documents";

/**
 * The published documents, read when a step first needs a language's. The
 * gate binding resolves on each read, as module mocks replace it after load.
 */
export const PublishedPaymentDocumentsLive = publishedPaymentDocuments(
  Layer.suspend(() => CoworkUnlimitedAutoRenewalReleaseGateForRun)
);

/** The documents a payment in `locale` accepts now. */
export const readPublishedPaymentDocuments = (locale: Locale) =>
  PaymentSubmitDocuments.pipe(
    Effect.flatMap(({ forLocale }) => forLocale(locale)),
    Effect.provide(PublishedPaymentDocumentsLive)
  );

/** The versions a Pay page shows and sends back with its submission. */
export type ShownPaymentDocuments = Parameters<
  typeof isCurrentPaymentSubmitAcceptance
>[1];

const shownDocuments = (
  documents: Parameters<typeof listPaymentSubmitDocuments>[0]
): ShownPaymentDocuments =>
  listPaymentSubmitDocuments(documents).map(({ key, hash }) => ({ key, hash }));

/** The versions the Pay page in `locale` shows now. */
export const readShownPaymentDocuments = (locale: Locale) =>
  readPublishedPaymentDocuments(locale).pipe(Effect.map(shownDocuments));

/**
 * The documents a submission accepts, read once so the caller records what
 * was checked, or the current versions when Pay showed others.
 */
export const readAcceptedPaymentDocuments = (
  locale: Locale,
  accepted: ShownPaymentDocuments | undefined
) =>
  readPublishedPaymentDocuments(locale).pipe(
    Effect.map((documents) =>
      accepted === undefined ||
      isCurrentPaymentSubmitAcceptance(documents, accepted)
        ? { status: "accepted" as const, documents }
        : { status: "changed" as const, shown: shownDocuments(documents) }
    )
  );
