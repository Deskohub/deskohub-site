import "server-only";

import { PaymentSubmitDocuments } from "@deskohub/workspace-backend/features/checkout/backend/checkout/payment-submit-documents";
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
