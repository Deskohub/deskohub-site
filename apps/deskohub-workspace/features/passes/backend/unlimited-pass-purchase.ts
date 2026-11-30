import "server-only";

export {
  beginUnlimitedPassPurchase,
  readUnlimitedCheckoutRenewal,
  resolvePassHolderCustomer,
} from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-purchase";

import { loadUnlimitedCheckoutContinuation as loadContinuation } from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-purchase";
import type { UnlimitedAutoRenewalDisclosure } from "@deskohub/workspace-domain/features/passes/unlimited-auto-renewal";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { AccountingDocumentSnapshots } from "@/features/accounting/backend/accounting-document-snapshots";
import { AccountingSnapshotKeyService } from "@/features/accounting/backend/accounting-snapshot-key.service";
import { type Locale, m } from "@/features/i18n";
import { getPaymentSubmitLegalDocuments } from "@/features/legal/payment-submit-evidence";
import type { OrderId } from "@/features/order";
import { PassPaymentTermsLive } from "./pass-payment-terms.server";

export const getUnlimitedPassPaymentDisclosure = (
  locale: Locale,
  earlyStartRequired: boolean,
  renewal?: UnlimitedAutoRenewalDisclosure
) => ({
  documents: getPaymentSubmitLegalDocuments(locale),
  ...(earlyStartRequired && {
    earlyStartRequest: m.unlimitedPassEarlyStartConsent({}, { locale }),
  }),
  ...(renewal && { renewal }),
});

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
