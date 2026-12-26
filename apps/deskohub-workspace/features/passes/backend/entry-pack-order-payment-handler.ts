import "server-only";

import { makeEntryPackOrderPaymentHandler as makePassPurchaseOrderPaymentHandler } from "@deskohub/workspace-backend/features/passes/backend/entry-pack-order-payment-handler";
import { makePassPurchaseFulfillment } from "@deskohub/workspace-backend/features/passes/backend/pass-purchase-fulfillment";
import { Effect } from "effect";
import { PublishedPaymentDocumentsLive } from "@/features/legal/published-payment-documents.server";

export { makePassPurchaseFulfillment };

/** The pass-purchase order handler with this runtime's fulfillment. */
export const makeEntryPackOrderPaymentHandler = Effect.flatMap(
  makePassPurchaseFulfillment,
  makePassPurchaseOrderPaymentHandler
).pipe(Effect.provide(PublishedPaymentDocumentsLive));
