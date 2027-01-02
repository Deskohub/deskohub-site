import * as Backend from "@deskohub/workspace-backend/features/checkout/backend/checkout/checkout-status.service";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { SharedAvailabilityInventoryLive } from "@/features/reservation/backend/availability-inventory-cache.server";
import { ReservationRecords } from "@/features/reservation/backend/reservation-records";
import { SeatingMapReleaseGate } from "@/features/reservation/backend/seating-map-release-gate";
import { ReservationInvitees } from "@/features/reservation-invitees/backend/reservation-invitees.service";
import { ReviewSandbox } from "@/features/review-accounts";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { LatePaymentVerificationService } from "../payment/late-payment-verification.service";
import { paymentVerificationRequestTimeout } from "../payment/payment-providers";
import { ProviderPaymentFinalizationService } from "../payment/provider-payment-finalization.service";
import { LatePaymentRecoveryRepository } from "../repositories/late-payment-recovery.repository";
import { PaymentAttemptRepository } from "../repositories/payment-attempt.repository";
import { QrPaymentRepository } from "../repositories/qr-payment.repository";
import { livePaymentPageProviderStatus } from "./payment-page-provider-status";

export {
  type CheckoutCoworkStatusSummary,
  type CheckoutMeetingRoomStatusSummary,
  type CheckoutOfficeStatusSummary,
  type CheckoutStatusReturnOutcome,
  type CheckoutStatusViewModel,
  type ICheckoutStatusService,
  withReviewSandboxStatus,
} from "@deskohub/workspace-backend/features/checkout/backend/checkout/checkout-status.service";
export { withBookedSelections } from "@deskohub/workspace-backend/features/checkout/checkout-status-view-model";

/** The backend status service with the Next app's Live wiring. */
export class CheckoutStatusService extends Backend.CheckoutStatusService {
  /** Reservation statuses with the app's provider verification timeout. */
  static Configured = this.withVerificationTimeout(
    paymentVerificationRequestTimeout
  );

  /**
   * The status service wired to read reservation details from `records`:
   * live for the status page, shared snapshots for customers' AI agents.
   */
  static withRecords = <E>(records: Layer.Layer<ReservationRecords, E>) =>
    this.Configured.pipe(
      Layer.provide(records),
      Layer.provide(ProviderPaymentFinalizationService.Live),
      Layer.provide(livePaymentPageProviderStatus),
      Layer.provide(LatePaymentVerificationService.Live),
      Layer.provide(LatePaymentRecoveryRepository.Default),
      Layer.provide(PaymentAttemptRepository.Default),
      Layer.provide(QrPaymentRepository.Default),
      Layer.provide(WorkspaceReservationRepository.Default),
      Layer.provide(ReviewSandbox.Default),
      Layer.provide(ReservationInvitees.Default),
      Layer.provide(WorkspaceDatabase.Default),
      Layer.provide(WorkspaceDotyposLayer),
      Layer.provide(SharedAvailabilityInventoryLive),
      Layer.provide(SeatingMapReleaseGate.Live)
    );

  static Live = this.withRecords(ReservationRecords.Live);
}
