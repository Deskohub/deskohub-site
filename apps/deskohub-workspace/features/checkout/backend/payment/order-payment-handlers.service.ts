import { InvoiceCancellationService } from "@deskohub/workspace-backend/features/accounting/invoice-cancellation.service";
import { reservationOrderPaymentHandler } from "@deskohub/workspace-backend/features/checkout/backend/payment/fulfilling-reservation-order-payment-handler";
import { OrderPaymentHandlers } from "@deskohub/workspace-backend/features/checkout/backend/payment/order-payment-handlers.service";
import { findOrderKind } from "@deskohub/workspace-backend/features/order/backend/order-kind";
import { GoogleCalendarWorkspaceLimitationsService } from "@deskohub/workspace-backend/features/reservation/backend/google-calendar-workspace-limitations.service";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { CustomerAccountSections } from "@/features/account/backend/customer-account-sections";
import { AccountingStorage } from "@/features/accounting/backend/accounting-storage";
import { InvoiceEmailDeliveryRepository } from "@/features/accounting/backend/invoice-email-delivery.repository";
import { InvoiceEmailDeliveryService } from "@/features/accounting/backend/invoice-email-delivery.service";
import type { OrderId } from "@/features/order";
import {
  makeEntryPackOrderPaymentHandler,
  makePassPurchaseFulfillment,
} from "@/features/passes/backend/entry-pack-order-payment-handler";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { WorkspaceEmailLayer } from "@/shared/backend/config/email.config";
import { CheckoutAnalytics } from "../analytics/checkout-analytics.service";
import { PaidFulfillmentQueueService } from "../fulfillment/paid-fulfillment-queue.service";
import { ReservationFulfillment } from "../fulfillment/reservation-fulfillment.service";
import { LatePaymentRecoveryRepository } from "../repositories/late-payment-recovery.repository";
import { livePaymentLifecycleRepository } from "../repositories/payment-lifecycle.repository";
import { LatePaymentRecoveryQueueService } from "./late-payment-recovery-queue.service";

export type { PaymentAdmissionDetailsFor } from "@deskohub/workspace-backend/features/checkout/backend/payment/order-payment-handlers.service";
export { OrderPaymentHandlers };

const orderPaymentHandlers = Layer.effect(
  OrderPaymentHandlers,
  Effect.gen(function* () {
    const database = yield* WorkspaceDatabase;
    const reservation = yield* reservationOrderPaymentHandler;
    const passPurchase = yield* makeEntryPackOrderPaymentHandler;
    return OrderPaymentHandlers.make(
      { reservation, "pass-purchase": passPurchase },
      (orderId) =>
        findOrderKind(orderId).pipe(
          Effect.provideService(WorkspaceDatabase, database)
        )
    );
  })
);

const passDelivery = Layer.mergeAll(
  WorkspaceEmailLayer,
  WorkspaceDotyposLayer,
  WorkspaceDatabaseAdvisoryLock.Default,
  CustomerAccountSections.Live,
  AccountingStorage.Live,
  InvoiceCancellationService.Live,
  InvoiceEmailDeliveryService.Live,
  InvoiceEmailDeliveryRepository.Live
).pipe(Layer.provideMerge(WorkspaceDatabase.Default));

const handlerDependencies = Layer.mergeAll(
  CheckoutAnalytics.Live,
  WorkspaceReservationRepository.Default,
  GoogleCalendarWorkspaceLimitationsService.Live,
  livePaymentLifecycleRepository,
  ReservationFulfillment.Live,
  PaidFulfillmentQueueService.Default,
  LatePaymentRecoveryRepository.Default,
  LatePaymentRecoveryQueueService.Default
).pipe(Layer.provideMerge(passDelivery));

export const liveOrderPaymentHandlers = orderPaymentHandlers.pipe(
  Layer.provide(handlerDependencies)
);

/**
 * Delivers paid pass purchases the Workspace backend settled: the Unlimited
 * days, the gift invitation, and the buyer's receipt and invoice. A delivery
 * that fails waits for the pass-purchase reconciliation to retry it.
 */
export const fulfillPassPurchases = (orderIds: readonly OrderId[]) => {
  // The API can deliver the pass itself. No website services are needed then.
  if (orderIds.length === 0) return Effect.void;
  return Effect.flatMap(makePassPurchaseFulfillment, (fulfill) =>
    Effect.forEach(
      orderIds,
      (orderId) =>
        fulfill(orderId).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Pass purchase fulfillment could not complete", {
              orderId,
              cause,
            })
          )
        ),
      { discard: true }
    )
  ).pipe(Effect.provide(passDelivery));
};
