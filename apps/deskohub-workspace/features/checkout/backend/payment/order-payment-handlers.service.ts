import { OrderPaymentHandlers } from "@deskohub/workspace-backend/features/checkout/backend/payment/order-payment-handlers.service";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { CustomerAccountSections } from "@/features/account/backend/customer-account-sections";
import { AccountingStorage } from "@/features/accounting/backend/accounting-storage";
import { InvoiceEmailDeliveryRepository } from "@/features/accounting/backend/invoice-email-delivery.repository";
import { InvoiceEmailDeliveryService } from "@/features/accounting/backend/invoice-email-delivery.service";
import { findOrderKind } from "@/features/order/backend/order-kind";
import { makeEntryPackOrderPaymentHandler } from "@/features/passes/backend/entry-pack-order-payment-handler";
import { GoogleCalendarWorkspaceLimitationsLive } from "@/features/reservation/backend/google-calendar-workspace-limitations.service";
import { WorkspaceReservationRepository } from "@/features/reservation/backend/workspace-reservation.repository";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { WorkspaceEmailLayer } from "@/shared/backend/config/email.config";
import { VercelQueuePublisher } from "@/shared/backend/queue/vercel-queue-publisher";
import { PaidFulfillmentQueueService } from "../fulfillment/paid-fulfillment-queue.service";
import { ReservationFulfillment } from "../fulfillment/reservation-fulfillment.service";
import { LatePaymentRecoveryRepository } from "../repositories/late-payment-recovery.repository";
import { livePaymentLifecycleRepository } from "../repositories/payment-lifecycle.repository";
import { LatePaymentRecoveryQueueService } from "./late-payment-recovery-queue.service";
import { makeReservationOrderPaymentHandler } from "./reservation-order-payment-handler";

export type { PaymentAdmissionDetailsFor } from "@deskohub/workspace-backend/features/checkout/backend/payment/order-payment-handlers.service";
export { OrderPaymentHandlers };

const orderPaymentHandlers = Layer.effect(
  OrderPaymentHandlers,
  Effect.gen(function* () {
    const database = yield* WorkspaceDatabase;
    const reservation = yield* makeReservationOrderPaymentHandler;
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

export const liveOrderPaymentHandlers = orderPaymentHandlers.pipe(
  Layer.provide(
    Layer.mergeAll(
      WorkspaceReservationRepository.Default,
      WorkspaceEmailLayer,
      WorkspaceDotyposLayer,
      GoogleCalendarWorkspaceLimitationsLive,
      WorkspaceDatabaseAdvisoryLock.Default,
      CustomerAccountSections.Live,
      AccountingStorage.Live,
      InvoiceEmailDeliveryService.Live,
      InvoiceEmailDeliveryRepository.Live,
      livePaymentLifecycleRepository,
      ReservationFulfillment.Live,
      PaidFulfillmentQueueService.Default.pipe(
        Layer.provide(VercelQueuePublisher)
      ),
      LatePaymentRecoveryRepository.Default,
      LatePaymentRecoveryQueueService.Default.pipe(
        Layer.provide(VercelQueuePublisher)
      )
    )
  ),
  Layer.provide(WorkspaceDatabase.Default)
);
