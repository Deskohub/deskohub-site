import "server-only";

export {
  beginUnlimitedPassPurchase,
  getUnlimitedPassPaymentDisclosure,
  readUnlimitedCheckoutRenewal,
  resolvePassHolderCustomer,
} from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-purchase";

import {
  getUnlimitedPassPaymentDisclosure,
  loadUnlimitedCheckoutContinuation as loadContinuation,
} from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-purchase";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { AccountingDocumentSnapshots } from "@/features/accounting/backend/accounting-document-snapshots";
import { AccountingSnapshotKeyService } from "@/features/accounting/backend/accounting-snapshot-key.service";
import type { OrderId } from "@/features/order";
import { PassPaymentTermsLive } from "./pass-payment-terms.server";

/** Where an Unlimited checkout continues, with the disclosure a payment shows. */
export const loadUnlimitedCheckoutContinuation = (
  orderId: OrderId,
  mode: "draft" | "submitted" | "payment"
) =>
  Effect.map(
    loadContinuation(orderId, mode).pipe(
      Effect.provide(
        Layer.mergeAll(
          PassPaymentTermsLive,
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
    ),
    (continuation) => {
      if (continuation?.kind !== "pay") return continuation;
      const { earlyStartRequired, renewal, ...payment } = continuation.payment;
      return {
        ...continuation,
        payment: {
          ...payment,
          disclosure: getUnlimitedPassPaymentDisclosure(
            continuation.locale,
            earlyStartRequired,
            renewal
          ),
        },
      };
    }
  );
