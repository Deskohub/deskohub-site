import {
  makeCheckoutPaymentRetry,
  CheckoutPaymentRetryService as RetryService,
} from "@deskohub/workspace-backend/features/checkout/backend/checkout/checkout-payment-retry.service";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { CustomerAccountLinkRepository } from "@/features/account/backend/customer-account-link.repository";
import { AccountingStorage } from "@/features/accounting/backend/accounting-storage";
import { ReservationAuthorizationService } from "@/features/reservation/backend/reservation-authorization.service";
import { ReservationInvitees } from "@/features/reservation-invitees/backend/reservation-invitees.service";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { SealedStateKeys } from "@/shared/backend/sealed-state-keys.service";
import { PaymentRetryHoldService } from "../holds/payment-retry-hold.service";
import { AttemptPromotionCodesRepository } from "../repositories/attempt-promotion-codes.repository";
import { LatePaymentRecoveryRepository } from "../repositories/late-payment-recovery.repository";
import { PaymentAttemptRepository } from "../repositories/payment-attempt.repository";
import { QrPaymentRepository } from "../repositories/qr-payment.repository";
import { CheckoutPricingService } from "./checkout-pricing.service";
import { PaymentRetryProviderCheck } from "./payment-retry-provider-check";

export {
  type PaymentRetryDetails,
  type PaymentRetryPreparation,
  toPaymentRetryStart,
} from "@deskohub/workspace-backend/features/checkout/backend/checkout/checkout-payment-retry.service";
export { PaymentRetryUnavailableError } from "@deskohub/workspace-backend/features/checkout/backend/checkout/payment-retry-unavailable";

export class CheckoutPaymentRetryService extends RetryService {
  static Default = makeCheckoutPaymentRetry(
    Effect.map(
      ReservationAuthorizationService,
      (authorization) => (input) =>
        authorization.authorize({ ...input, permission: "retry-payment" })
    )
  );
  /**
   * The service deciding who may retry a payment through `authorization`,
   * such as one reading the customer API's session.
   */
  static withAuthorization = <E, R>(
    authorization: Layer.Layer<ReservationAuthorizationService, E, R>
  ) =>
    this.Default.pipe(
      Layer.provide(
        Layer.mergeAll(
          authorization,
          PaymentRetryHoldService.Live,
          PaymentRetryProviderCheck.Live,
          CheckoutPricingService.Live,
          AccountingStorage.Live,
          WorkspaceDotyposLayer,
          SealedStateKeys.Default,
          Layer.mergeAll(
            WorkspaceReservationRepository.Default,
            PaymentAttemptRepository.Default,
            LatePaymentRecoveryRepository.Default,
            AttemptPromotionCodesRepository.Default,
            QrPaymentRepository.Default,
            CustomerAccountLinkRepository.Default,
            ReservationInvitees.Default
          ).pipe(Layer.provide(WorkspaceDatabase.Default))
        )
      )
    );

  static Live = this.withAuthorization(ReservationAuthorizationService.Live);
}
