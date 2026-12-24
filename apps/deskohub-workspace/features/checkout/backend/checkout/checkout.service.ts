import { SavedCardContractRepository } from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card-contract.repository";
import {
  CheckoutService as BackendCheckoutService,
  makeCheckoutServiceLayer,
} from "@deskohub/workspace-backend/features/checkout/backend/checkout/checkout.service";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { CustomerAccountSections } from "@/features/account";
import { makeAccountingDocumentSnapshot } from "@/features/accounting/accounting-document-snapshot";
import { AccountingStorage } from "@/features/accounting/backend/accounting-storage";
import { payableCheckoutFromReservations } from "@/features/checkout/backend/checkout/payable-checkout.service";
import { isEarlyPerformanceRequestRequired } from "@/features/legal/early-performance";
import { PublishedPaymentDocumentsLive } from "@/features/legal/published-payment-documents.server";
import { CoworkPassesReleaseGateForRun } from "@/features/passes/backend/cowork-passes-release-gate";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { SealedStateKeys } from "@/shared/backend/sealed-state-keys.service";
import { CheckoutAnalytics } from "../analytics/checkout-analytics.service";
import { FioAccountPollRepository } from "../fio/fio-account-poll.repository";
import { fioPollWake } from "../fio/fio-poll-wake.service";
import { liveOrderPaymentHandlers } from "../payment/order-payment-handlers.service";
import { PaymentProvidersLive } from "../payment/payment-providers";
import { startPaymentSession } from "../payment/payment-session";
import { LegalEvidenceEventRepository } from "../repositories/legal-evidence-event.repository";
import { PaymentAttemptRepository } from "../repositories/payment-attempt.repository";
import { livePaymentLifecycleRepository } from "../repositories/payment-lifecycle.repository";
import { QrPaymentRepository } from "../repositories/qr-payment.repository";
import { CheckoutPricingService } from "./checkout-pricing.service";
import { paymentPageProviderStatus } from "./payment-page-provider-status";
import { getReservationStatusPath } from "./reservation-status-url";

export { CheckoutError } from "@deskohub/workspace-backend/features/checkout/backend/checkout/checkout.service";

const checkoutService = makeCheckoutServiceLayer({
  reservationStatusPath: getReservationStatusPath,
  paymentSession: startPaymentSession,
  earlyPerformanceRequired: isEarlyPerformanceRequestRequired,
  accountingSnapshot: makeAccountingDocumentSnapshot,
});

export class CheckoutService extends BackendCheckoutService {
  static Default = checkoutService;
  static Live = checkoutService.pipe(
    Layer.provide(CoworkPassesReleaseGateForRun),
    Layer.provide(CustomerAccountSections.Live),
    Layer.provide(SavedCardContractRepository.Default),
    Layer.provide(payableCheckoutFromReservations),
    Layer.provide(LegalEvidenceEventRepository.Default),
    Layer.provide(PublishedPaymentDocumentsLive),
    Layer.provide(CheckoutAnalytics.Live),
    Layer.provide(liveOrderPaymentHandlers),
    Layer.provide(PaymentAttemptRepository.Default),
    Layer.provide(livePaymentLifecycleRepository),
    Layer.provide(QrPaymentRepository.Default),
    Layer.provide(AccountingStorage.Live),
    Layer.provide(
      fioPollWake.pipe(Layer.provide(FioAccountPollRepository.Default))
    ),
    Layer.provide(WorkspaceReservationRepository.Default),
    Layer.provide(WorkspaceDatabase.Default),
    Layer.provide(WorkspaceDotyposLayer),
    Layer.provide(paymentPageProviderStatus),
    Layer.provide(PaymentProvidersLive),
    Layer.provide(CheckoutPricingService.Live),
    Layer.provide(SealedStateKeys.Default)
  );
}
