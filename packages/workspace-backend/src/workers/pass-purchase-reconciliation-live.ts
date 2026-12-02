import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "../db/postgres-advisory-lock";
import { CustomerAccountSections } from "../features/account/backend/customer-account-sections";
import { CustomerAuthentication } from "../features/account/backend/customer-authentication.service";
import { CustomerEmailLocaleService } from "../features/account/backend/customer-email-locale.service";
import { AccountingDocumentSnapshots } from "../features/accounting/accounting-document-snapshots";
import { AccountingSnapshotKeyService } from "../features/accounting/accounting-snapshot-key.service";
import { AccountingStorage } from "../features/accounting/accounting-storage";
import { invoiceCancellationNoticesLayer } from "../features/accounting/backend/invoice-cancellation-notice-delivery";
import { InvoiceEmailDeliveryService } from "../features/accounting/backend/invoice-email-delivery.service";
import { ReservationInvoiceService } from "../features/accounting/backend/reservation-invoice.service";
import { InvoiceCancellationService } from "../features/accounting/invoice-cancellation.service";
import { InvoiceEmailDeliveryRepository } from "../features/accounting/invoice-email-delivery.repository";
import { ReservationAdministrationService } from "../features/administration/reservation-administration.service";
import { CheckoutAnalyticsLive } from "../features/checkout/backend/analytics/checkout-analytics-live";
import { WorkspaceCheckoutNetworkDetailsService } from "../features/checkout/backend/fulfillment/network-details.service";
import { PaidFulfillmentQueueService } from "../features/checkout/backend/fulfillment/paid-fulfillment-queue-publication";
import { WorkspaceReservationEmailService } from "../features/checkout/backend/fulfillment/workspace-reservation-email.service";
import { reservationOrderPaymentHandler } from "../features/checkout/backend/payment/fulfilling-reservation-order-payment-handler";
import { LatePaymentRecoveryQueueService } from "../features/checkout/backend/payment/late-payment-recovery-queue.service";
import { OrderPaymentHandlers } from "../features/checkout/backend/payment/order-payment-handlers.service";
import { PaymentRefundService } from "../features/checkout/backend/payment/payment-refund.service";
import { ProviderPaymentFinalizationService } from "../features/checkout/backend/payment/provider-payment-finalization.service";
import { LatePaymentRecoveryRepository } from "../features/checkout/backend/repositories/late-payment-recovery.repository";
import { PaymentAttemptRepository } from "../features/checkout/backend/repositories/payment-attempt.repository";
import { livePaymentLifecycleRepository } from "../features/checkout/backend/repositories/payment-lifecycle.repository";
import { PaymentRefundRepository } from "../features/checkout/backend/repositories/payment-refund.repository";
import { WorkspaceTableAssignmentService } from "../features/checkout/backend/reservation/workspace-table-assignment.service";
import { StandaloneFeatureFlagSourcesLayer } from "../features/feature-flags/backend/standalone-feature-flag-sources";
import { WorkspaceFeatureFlagService } from "../features/feature-flags/backend/workspace-feature-flag.service";
import { findOrderKind } from "../features/order/backend/order-kind";
import {
  PassReservationCancellationFailed,
  PassReservationCanceller,
} from "../features/passes/admin/pass-reservation-canceller";
import { CoworkUnlimitedAutoRenewalReleaseGateForRun } from "../features/passes/backend/cowork-unlimited-auto-renewal-release-gate";
import { makeEntryPackOrderPaymentHandler } from "../features/passes/backend/entry-pack-order-payment-handler";
import { passPaymentTerms } from "../features/passes/backend/pass-payment-terms";
import { makePassPurchaseFulfillment } from "../features/passes/backend/pass-purchase-fulfillment";
import { PassDayMoves } from "../features/passes/backend/unlimited-pass-day-moves";
import { GoogleCalendarWorkspaceLimitationsService } from "../features/reservation/backend/google-calendar-workspace-limitations.service";
import { WorkspaceReservationRepository } from "../features/reservation/backend/workspace-reservation.repository";
import { ReservationAccessRepository } from "../features/reservation-access/backend/reservation-access.repository";
import { ReservationAccessService } from "../features/reservation-access/backend/reservation-access.service";
import { ReservationInvitations } from "../features/reservation-invitees/backend/reservation-invitations.service";
import { ReservationInviteeEmailKeys } from "../features/reservation-invitees/backend/reservation-invitee-email-keys.service";
import { ReservationInvitees } from "../features/reservation-invitees/backend/reservation-invitees.service";
import { OpenSpaceTableMoves } from "../features/team-table/backend/open-space-table-moves";
import { TeamTableHoldClaims } from "../features/team-table/backend/team-table-hold-claims";
import { WorkspaceServerAnalyticsLayer } from "../shared/backend/analytics/workspace-server-analytics";
import { WorkspaceDotyposLayer } from "../shared/backend/config/dotypos.config";
import { WorkspaceEmailLayer } from "../shared/backend/config/email.config";
import { WorkspaceIgloohomeLayer } from "../shared/backend/config/igloohome.config";
import { ConfiguredCloudTasksPublisher } from "../shared/backend/queue/configured-cloud-tasks-publisher";
import { SealedStateKeys } from "../shared/sealed-state-keys.service";
import { WorkerPaymentProviders } from "./payment-provider";
import { WorkerReservationFulfillmentLive } from "./reservation-fulfillment-live";

const database = WorkspaceDatabase.Default;
const lock = WorkspaceDatabaseAdvisoryLock.Default;
const reservations = WorkspaceReservationRepository.Default.pipe(
  Layer.provide(database)
);
const email = WorkspaceEmailLayer.pipe(
  Layer.provideMerge(WorkspaceServerAnalyticsLayer)
);
const flags = WorkspaceFeatureFlagService.Default.pipe(
  Layer.provide(StandaloneFeatureFlagSourcesLayer)
);
const sections = CustomerAccountSections.ForProvidedAuthentication.pipe(
  Layer.provide(CustomerAuthentication.NoSession)
);

const invoiceEmailDependencies = Layer.merge(AccountingStorage.Live, email);
const invoiceDeliveryLedger = InvoiceEmailDeliveryRepository.Default.pipe(
  Layer.provide(database)
);
const cancellationNotices = invoiceCancellationNoticesLayer.pipe(
  Layer.provide(invoiceEmailDependencies)
);
const invoiceDelivery = InvoiceEmailDeliveryService.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      invoiceEmailDependencies,
      invoiceDeliveryLedger,
      cancellationNotices
    )
  )
);
const reservationInvoices = ReservationInvoiceService.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      AccountingStorage.Live,
      WorkspaceDotyposLayer,
      reservations,
      invoiceDelivery
    )
  ),
  Layer.orDie
);

const invitations = ReservationInvitations.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      ReservationInvitees.Live.pipe(
        Layer.provide(ReservationInviteeEmailKeys.Live),
        Layer.provide(SealedStateKeys.Default),
        Layer.provide(database)
      ),
      reservations
    )
  )
);

const tableAssignment = WorkspaceTableAssignmentService.Default.pipe(
  Layer.provide(reservations),
  Layer.provide(WorkspaceDotyposLayer)
);

/** Reservation administration as the reconciliation's pass changes use it. */
const reservationAdministration =
  ReservationAdministrationService.perOperationOver(
    Layer.mergeAll(
      lock,
      WorkspaceReservationEmailService.Default.pipe(
        Layer.provide(
          Layer.provideMerge(
            invitations,
            Layer.mergeAll(
              email,
              WorkspaceCheckoutNetworkDetailsService.Default,
              CustomerEmailLocaleService.Live
            )
          )
        )
      ),
      reservations,
      WorkspaceDotyposLayer,
      flags,
      InvoiceCancellationService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            database,
            AccountingStorage.Live,
            invoiceDeliveryLedger,
            cancellationNotices
          )
        )
      ),
      PaidFulfillmentQueueService.Default,
      reservationInvoices,
      PaymentRefundService.Default.pipe(
        Layer.provide(PaymentRefundRepository.Default),
        Layer.provide(database),
        Layer.provide(WorkerPaymentProviders)
      ),
      AccountingDocumentSnapshots.Default.pipe(
        Layer.provide(AccountingSnapshotKeyService.Default)
      ),
      ReservationAccessService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            ReservationAccessRepository.WithSecureRandom.pipe(
              Layer.provide(database)
            ),
            WorkspaceIgloohomeLayer
          )
        )
      ),
      tableAssignment
    ).pipe(Layer.provideMerge(database))
  );

const passReservationCanceller = Layer.effect(
  PassReservationCanceller,
  Effect.gen(function* () {
    const administration = yield* ReservationAdministrationService;
    return {
      cancel: (input) =>
        administration.cancel(input).pipe(
          Effect.asVoid,
          Effect.mapError(
            (cause) => new PassReservationCancellationFailed({ cause })
          )
        ),
    };
  })
).pipe(Layer.provide(reservationAdministration));

const orderPaymentHandlers = Layer.effect(
  OrderPaymentHandlers,
  Effect.gen(function* () {
    const db = yield* WorkspaceDatabase;
    const reservation = yield* reservationOrderPaymentHandler;
    const passPurchase = yield* Effect.flatMap(
      makePassPurchaseFulfillment,
      makeEntryPackOrderPaymentHandler
    ).pipe(
      Effect.provide(
        passPaymentTerms(
          CoworkUnlimitedAutoRenewalReleaseGateForRun.pipe(
            Layer.provide(StandaloneFeatureFlagSourcesLayer)
          )
        )
      )
    );
    return OrderPaymentHandlers.make(
      { reservation, "pass-purchase": passPurchase },
      (orderId) =>
        findOrderKind(orderId).pipe(
          Effect.provideService(WorkspaceDatabase, db)
        )
    );
  })
).pipe(
  Layer.provide(
    Layer.mergeAll(
      reservations,
      email,
      WorkspaceDotyposLayer,
      GoogleCalendarWorkspaceLimitationsService.Live,
      lock,
      sections,
      AccountingStorage.Live,
      invoiceDelivery,
      invoiceDeliveryLedger,
      livePaymentLifecycleRepository,
      WorkerReservationFulfillmentLive,
      PaidFulfillmentQueueService.Default,
      LatePaymentRecoveryRepository.Default,
      LatePaymentRecoveryQueueService.Default
    ).pipe(Layer.provideMerge(database))
  )
);

const finalization = ProviderPaymentFinalizationService.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      PaymentAttemptRepository.Default,
      orderPaymentHandlers,
      CheckoutAnalyticsLive.pipe(Layer.provide(WorkspaceServerAnalyticsLayer)),
      WorkerPaymentProviders
    ).pipe(Layer.provideMerge(database))
  )
);

/**
 * What the pass-purchase reconciliation runs over in the scheduler worker:
 * the deployment's database, Dotypos, Nexi, Resend, Igloohome and PostHog,
 * with release gates read through the standalone flag sources and queue
 * publications sent as Cloud Tasks. Each provider reads its config when the
 * layer is built, so build it per run.
 */
export const WorkerPassPurchaseReconciliationLive = Layer.mergeAll(
  Layer.mergeAll(
    PassDayMoves.Default,
    OpenSpaceTableMoves.Default,
    TeamTableHoldClaims.Default
  ).pipe(
    Layer.provideMerge(reservations),
    Layer.provide(Layer.mergeAll(database, lock, WorkspaceDotyposLayer))
  ),
  lock,
  WorkspaceDotyposLayer,
  passReservationCanceller,
  orderPaymentHandlers,
  WorkerPaymentProviders,
  finalization
).pipe(
  Layer.provideMerge(ConfiguredCloudTasksPublisher),
  Layer.provideMerge(database)
);
