import "server-only";

import {
  type EntryPackStatus,
  loadEntryPackStatus,
} from "@deskohub/workspace-backend/features/passes/backend/entry-pack-status";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import type { PassCheckoutResults } from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import { LatePaymentVerificationService } from "@/features/checkout/backend/payment/late-payment-verification.service";
import { ProviderPaymentFinalizationService } from "@/features/checkout/backend/payment/provider-payment-finalization.service";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import type { Locale } from "@/features/i18n";
import { type OrderId, orderIdSchema } from "@/features/order";
import { VercelQueuePublisher } from "@/shared/backend/queue/vercel-queue-publisher";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { withWorkspaceRequestContext } from "@/shared/backend/workspace-request-context";
import { passesBackend } from "@/shared/rpc/workspace-backend-preview.server";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import {
  loadPassPurchaseStatusRemotely,
  type RemotePassPurchaseStatus,
} from "./pass-checkout-transport.server";

type WirePassPurchaseStatus = typeof PassCheckoutResults.purchaseStatus.Type;

export type EntryPackStatusPage = EntryPackStatus & {
  readonly recordedRefund?: Money;
};

/** A status the backend sent, typed as this deployment reads its own. */
const fromWireStatus = (status: WirePassPurchaseStatus): EntryPackStatus => {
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

const fromWire = (status: RemotePassPurchaseStatus): EntryPackStatusPage => {
  const domain = fromWireStatus(status);
  return status.recordedRefund !== undefined
    ? { ...domain, recordedRefund: status.recordedRefund }
    : domain;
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
      const local: EntryPackStatusPage = yield* loadEntryPackStatus(
        orderId
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            WorkspaceDatabase.Default,
            CurrentCustomerAccount.Live,
            ProviderPaymentFinalizationService.Live,
            LatePaymentVerificationService.Live
          ).pipe(Layer.provide(VercelQueuePublisher))
        )
      );
      return local;
    }
    const status = yield* loadPassPurchaseStatusRemotely(
      orderId,
      "site",
      locale,
      preview
    );
    return fromWire(status);
  },
  (effect, _orderId, requestHeaders) =>
    effect.pipe(
      withWorkspaceRequestContext(requestHeaders),
      runWorkspaceEffect("entryPack.status.load")
    )
);
