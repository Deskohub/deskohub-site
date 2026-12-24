import "server-only";

import { publishedPaymentDocuments } from "@deskohub/workspace-backend/features/legal/published-payment-documents";
import { Layer } from "effect";
import { CoworkUnlimitedAutoRenewalReleaseGateForRun } from "@/features/passes/backend/cowork-unlimited-auto-renewal-release-gate";

export { listPublishedPaymentDocuments } from "@deskohub/workspace-backend/features/legal/published-payment-documents";

/**
 * The published documents, read when a step first needs a language's. The
 * gate binding resolves on each read, as module mocks replace it after load.
 */
export const PublishedPaymentDocumentsLive = publishedPaymentDocuments(
  Layer.suspend(() => CoworkUnlimitedAutoRenewalReleaseGateForRun)
);
