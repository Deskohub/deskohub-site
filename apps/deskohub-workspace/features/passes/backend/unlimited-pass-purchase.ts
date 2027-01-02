import "server-only";

export {
  beginUnlimitedPassPurchase,
  readUnlimitedCheckoutRenewal,
  readUnlimitedPassPaymentDisclosure,
} from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-purchase";

import {
  loadUnlimitedCheckoutContinuation as loadContinuation,
  readUnlimitedPassPaymentDisclosure,
} from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-purchase";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { AccountingDocumentSnapshots } from "@/features/accounting/backend/accounting-document-snapshots";
import { AccountingSnapshotKeyService } from "@/features/accounting/backend/accounting-snapshot-key.service";
import { PublishedPaymentDocumentsLive } from "@/features/legal/published-payment-documents.server";
import type { OrderId } from "@/features/order";

/** Where an Unlimited checkout continues, with the disclosure a payment shows. */
export const loadUnlimitedCheckoutContinuation = (
  orderId: OrderId,
  mode: "draft" | "submitted" | "payment"
) =>
  loadContinuation(orderId, mode).pipe(
    Effect.flatMap(
      Effect.fnUntraced(function* (continuation) {
        if (continuation?.kind !== "pay") return continuation;
        const { earlyStartRequired, renewal, ...payment } =
          continuation.payment;
        return {
          ...continuation,
          payment: {
            ...payment,
            disclosure: yield* readUnlimitedPassPaymentDisclosure(
              continuation.locale,
              earlyStartRequired,
              renewal
            ),
          },
        };
      })
    ),
    Effect.provide(
      Layer.mergeAll(
        PublishedPaymentDocumentsLive,
        AccountingDocumentSnapshots.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              WorkspaceDatabase.Default,
              AccountingSnapshotKeyService.Default
            )
          )
        )
      )
    )
  );
