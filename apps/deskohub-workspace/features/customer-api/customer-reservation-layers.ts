import { CustomerReservationLayers as BackendCustomerReservationLayers } from "@deskohub/workspace-backend/features/customer-api/customer-reservation-layers";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import { CustomerReservationHistoryWithAccessService } from "@/features/account/backend/customer-reservation-history-with-access.service";
import { ReservationInvoicePdfService } from "@/features/accounting/backend/reservation-invoice-pdf.service";
import { checkoutPaymentPageWithAuthorization } from "@/features/checkout/backend/checkout/checkout-payment-page.service";
import { CheckoutPaymentRetryService } from "@/features/checkout/backend/checkout/checkout-payment-retry.service";
import { CheckoutStatusService } from "@/features/checkout/backend/checkout/checkout-status.service";
import { ReferralReleaseGateForRun } from "@/features/referrals/referral-release-gate-run";
import { ReservationAccessService } from "@/features/reservation/backend/reservation-access.service";
import { ReservationAuthorizationService } from "@/features/reservation/backend/reservation-authorization.service";
import { ReservationWithdrawalAvailability } from "@/features/reservation/backend/reservation-withdrawals";
import { WorkspaceReservationRepository } from "@/features/reservation/backend/workspace-reservation.repository";
import { addReservationInviteesServices } from "@/features/reservation-invitees/backend/add-reservation-invitees";
import { resendReservationInvitationServices } from "@/features/reservation-invitees/backend/resend-reservation-invitation";
import { WithdrawalRepository } from "@/features/withdrawal/backend/withdrawal.repository";
import { WithdrawalService } from "@/features/withdrawal/backend/withdrawal.service";
import { WithdrawalReleaseGateForRun } from "@/features/withdrawal/backend/withdrawal-release-gate-run";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { VercelQueuePublisher } from "@/shared/backend/queue/vercel-queue-publisher";
import { CustomerInvitedReservationsService } from "./customer-invited-reservations.service";

export type { CustomerReservationServiceLayers } from "@deskohub/workspace-backend/features/customer-api/customer-reservation-layers";

/**
 * The reservation Layers the Next app serves the customer API with, wired
 * to the app's storage, Dotypos and queue.
 */
export class CustomerReservationLayers extends BackendCustomerReservationLayers {
  static Live = Layer.succeed(this, {
    orderLocale: (orderId) =>
      Effect.flatMap(WorkspaceReservationRepository, (reservations) =>
        reservations.findById(orderId)
      ).pipe(
        Effect.map((reservation) => reservation?.locale ?? null),
        Effect.provide(WorkspaceReservationRepository.Live)
      ),
    currentAccount: CurrentCustomerAccount.ForProvidedAuthentication,
    // The online withdrawal entry points show while their gate is open.
    history: (authorization) =>
      CustomerReservationHistoryWithAccessService.withAuthorization(
        authorization
      ).pipe(
        Layer.provide(
          ReservationWithdrawalAvailability.ForProvidedGate.pipe(
            Layer.provide(WithdrawalReleaseGateForRun)
          )
        )
      ),
    authorization: ReservationAuthorizationService.ForProvidedAuthentication,
    invitedReservations: (access, account) =>
      CustomerInvitedReservationsService.withAccess(access, account).pipe(
        Layer.provide(WorkspaceDotyposLayer),
        Layer.provide(WorkspaceDatabase.Default)
      ),
    invitationResend: resendReservationInvitationServices,
    invitationAdd: addReservationInviteesServices,
    checkoutStatus: CheckoutStatusService.Live.pipe(
      Layer.provide(VercelQueuePublisher)
    ),
    paymentPage: checkoutPaymentPageWithAuthorization,
    paymentRetry: (authorization) =>
      CheckoutPaymentRetryService.withAuthorization(authorization).pipe(
        Layer.provide(ReferralReleaseGateForRun),
        Layer.provide(VercelQueuePublisher)
      ),
    access: ReservationAccessService.withAuthorization,
    invoice: ReservationInvoicePdfService.withAuthorization,
    withdrawalRecords: WithdrawalRepository.Live,
    withdrawals: Layer.mergeAll(
      WithdrawalService.ForProvidedAuthentication,
      WithdrawalReleaseGateForRun
    ),
  });
}
