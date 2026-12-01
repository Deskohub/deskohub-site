import "server-only";

export {
  type EntryPackStatus,
  loadEntryPackStatus,
} from "@deskohub/workspace-backend/features/passes/backend/entry-pack-status";

import {
  type EntryPackStatus,
  loadEntryPackStatus,
} from "@deskohub/workspace-backend/features/passes/backend/entry-pack-status";
import type { PassCheckoutResults } from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import { LatePaymentVerificationService } from "@/features/checkout/backend/payment/late-payment-verification.service";
import { ProviderPaymentFinalizationService } from "@/features/checkout/backend/payment/provider-payment-finalization.service";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import type { Locale } from "@/features/i18n";
import { type OrderId, orderIdSchema } from "@/features/order";
import { expireCacheTag } from "@/shared/backend/cache-invalidation";
import { VercelQueuePublisher } from "@/shared/backend/queue/vercel-queue-publisher";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { withWorkspaceRequestContext } from "@/shared/backend/workspace-request-context";
import { passesBackend } from "@/shared/rpc/workspace-backend-preview.server";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import { loadPassPurchaseStatusRemotely } from "./pass-checkout-transport.server";

type WirePassPurchaseStatus = typeof PassCheckoutResults.purchaseStatus.Type;

/** A status the backend sent, typed as this deployment reads its own. */
const fromWire = (status: WirePassPurchaseStatus): EntryPackStatus => {
  if (!("orderId" in status)) return status;
  const orderId = orderIdSchema.make(status.orderId);
  switch (status.status) {
    case "granted":
    case "grant_cancelled":
      return {
        ...status,
        orderId,
        validFrom: plainDateStringSchema.make(status.validFrom),
        validUntil: plainDateStringSchema.make(status.validUntil),
      };
    case "paid": {
      const { gift, autoRenewal, ...details } = status;
      const paid = {
        ...details,
        orderId,
        paidAt: Temporal.Instant.from(status.paidAt),
        validFrom: plainDateStringSchema.make(status.validFrom),
        validUntil: plainDateStringSchema.make(status.validUntil),
      };
      return gift
        ? {
            ...paid,
            gift: true,
            invitation: gift.invitation,
            claimed: gift.claimed,
            maskedHolderEmail: gift.maskedHolderEmail,
          }
        : {
            ...paid,
            gift: false,
            ...(autoRenewal && {
              autoRenewal: {
                nextRenewalOn: plainDateStringSchema.make(
                  autoRenewal.nextRenewalOn
                ),
                amount: autoRenewal.amount,
              },
            }),
          };
    }
    case "cancelled":
    case "expired":
    case "failed": {
      const { priorPaymentAttemptId, ...ended } = status;
      return {
        ...ended,
        orderId,
        retryPath: status.retryPath,
        ...(priorPaymentAttemptId && {
          priorPaymentAttemptId: paymentAttemptIdSchema.make(
            priorPaymentAttemptId
          ),
        }),
      };
    }
    case "pending":
      return { ...status, orderId, paymentPage: status.paymentPage };
    default:
      return { ...status, orderId };
  }
};

/**
 * The pass purchase status page's status, on this deployment or through
 * `PassesCheckout.refreshPurchaseStatus`, which may settle its payment.
 */
export const loadEntryPackStatusPage = Effect.fn(
  "passes.loadEntryPackStatusPage"
)(
  function* (orderId: OrderId, _requestHeaders: Headers, locale: Locale) {
    const { transport, preview } = yield* passesBackend;
    if (transport === "local") {
      return yield* loadEntryPackStatus(orderId).pipe(
        Effect.provide(
          Layer.mergeAll(
            WorkspaceDatabase.Default,
            CurrentCustomerAccount.Live,
            ProviderPaymentFinalizationService.Live,
            LatePaymentVerificationService.Live
          ).pipe(Layer.provide(VercelQueuePublisher))
        )
      );
    }
    const { status, invalidated } = yield* loadPassPurchaseStatusRemotely(
      orderId,
      "site",
      locale,
      preview
    );
    yield* Effect.forEach(invalidated, expireCacheTag, { discard: true });
    return fromWire(status);
  },
  (effect, _orderId, requestHeaders) =>
    effect.pipe(
      withWorkspaceRequestContext(requestHeaders),
      runWorkspaceEffect("entryPack.status.load")
    )
);
