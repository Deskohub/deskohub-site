import { Duration, Effect, Layer } from "effect";
import { ConfiguredCloudTasksPublisher } from "../../shared/backend/queue/configured-cloud-tasks-publisher";
import {
  ContainerCalendarResources,
  ContainerGoogleCalendar,
} from "../../shared/container-calendar";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import { AccountingDocumentSnapshots } from "../accounting/accounting-document-snapshots";
import { AccountingSnapshotKeyService } from "../accounting/accounting-snapshot-key.service";
import { StandaloneFeatureFlagSourcesLayer } from "../feature-flags/backend/standalone-feature-flag-sources";
import { AdvisoryAvailabilityInventory } from "../reservation/backend/availability-inventory";
import { GoogleCalendarWorkspaceLimitationsService } from "../reservation/backend/google-calendar-workspace-limitations.service";
import { ReservationRecords } from "../reservation/backend/reservation-records";
import { SeatingMapReleaseGate } from "../reservation/backend/seating-map-release-gate";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { ReservationInviteeEmailKeys } from "../reservation-invitees/backend/reservation-invitee-email-keys.service";
import { ReservationInvitees } from "../reservation-invitees/backend/reservation-invitees.service";
import { ReviewSandbox } from "../review-accounts/backend/review-sandbox.service";
import { CheckoutAnalytics } from "./backend/analytics/checkout-analytics.service";
import { CheckoutStatusService } from "./backend/checkout/checkout-status.service";
import { PaymentPageProviderStatus } from "./backend/checkout/payment-page-provider-status";
import { LatePaymentVerificationService } from "./backend/payment/late-payment-verification.service";
import { checkoutPaymentProviderMode } from "./backend/payment/payment-provider-selection";
import { ProviderPaymentFinalizationService } from "./backend/payment/provider-payment-finalization.service";
import { LatePaymentRecoveryRepository } from "./backend/repositories/late-payment-recovery.repository";
import { PaymentAttemptRepository } from "./backend/repositories/payment-attempt.repository";
import { PaymentLifecycleRepository } from "./backend/repositories/payment-lifecycle.repository";
import { QrPaymentRepository } from "./backend/repositories/qr-payment.repository";
import {
  getProviderRuntime,
  orderHandlers,
  queueServices,
} from "./checkout-payment-runtime";

const inventory = AdvisoryAvailabilityInventory.Provider.pipe(
  Layer.provide(
    GoogleCalendarWorkspaceLimitationsService.Default.pipe(
      Layer.provide(
        Layer.merge(ContainerCalendarResources, ContainerGoogleCalendar)
      )
    )
  )
);

/**
 * The API process has no product analytics sink; payment events a status
 * refresh records are dropped.
 */
const unrecordedAnalytics = Layer.succeed(CheckoutAnalytics, {
  reservationStarted: () => Effect.void,
  reservationAbandoned: () => Effect.void,
  reservationCompleted: () => Effect.void,
  reservationFulfilled: () => Effect.void,
  paymentStarted: () => Effect.void,
  paymentCompleted: () => Effect.void,
  paymentAbandoned: () => Effect.void,
  paymentFailed: () => Effect.void,
  availabilityResult: () => Effect.void,
  prePaymentOutcome: () => Effect.void,
});

/**
 * The checkout status service in the API process. Provider settings are read
 * when the layer is built and Nexi only when a payment is read, so importing
 * this builds nothing. Queue messages go to Cloud Tasks; the seating map gate
 * reads the standalone feature flags.
 */
export const ContainerCheckoutStatus = Layer.unwrap(
  Effect.gen(function* () {
    const mode = yield* checkoutPaymentProviderMode;
    const { providers, timeout } = yield* getProviderRuntime(mode);
    const verificationTimeout = Duration.millis(timeout);
    const payments = Layer.mergeAll(
      orderHandlers(ConfiguredCloudTasksPublisher),
      PaymentPageProviderStatus.withVerificationTimeout(verificationTimeout),
      unrecordedAnalytics
    ).pipe(
      Layer.provide(queueServices(ConfiguredCloudTasksPublisher)),
      Layer.provideMerge(providers)
    );
    return CheckoutStatusService.withVerificationTimeout(
      verificationTimeout
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          ReviewSandbox.Default,
          ProviderPaymentFinalizationService.Default,
          LatePaymentVerificationService.Default,
          ReservationRecords.Provider,
          inventory,
          ReservationInvitees.Live.pipe(
            Layer.provide(ReservationInviteeEmailKeys.Live)
          ),
          SeatingMapReleaseGate.Live.pipe(
            Layer.provide(StandaloneFeatureFlagSourcesLayer)
          )
        )
      ),
      Layer.provideMerge(payments),
      Layer.provideMerge(
        Layer.mergeAll(
          LatePaymentRecoveryRepository.Default,
          PaymentAttemptRepository.Default,
          PaymentLifecycleRepository.Default.pipe(
            Layer.provide(
              AccountingDocumentSnapshots.Default.pipe(
                Layer.provide(AccountingSnapshotKeyService.Default)
              )
            )
          ),
          QrPaymentRepository.Default,
          WorkspaceReservationRepository.Default
        )
      ),
      Layer.provideMerge(SealedStateKeys.Default),
      Layer.provideMerge(ContainerDotypos)
    );
  })
);

export type ContainerCheckoutStatusError = Layer.Error<
  typeof ContainerCheckoutStatus
>;
export type ContainerCheckoutStatusRequirements = Layer.Services<
  typeof ContainerCheckoutStatus
>;
