import { AccountDataExportService as Capability } from "@deskohub/workspace-backend/features/account/backend/account-data-export.service";
import { AccountAuthExportRecords } from "@deskohub/workspace-backend/features/account/backend/auth/account-auth-export-records";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { AccountingStorage } from "@/features/accounting/backend/accounting-storage";
import { InvoiceEmailDeliveryRepository } from "@/features/accounting/backend/invoice-email-delivery.repository";
import { DiscountApplicationRepository } from "@/features/checkout/backend/repositories/discount-application.repository";
import { LatePaymentRecoveryRepository } from "@/features/checkout/backend/repositories/late-payment-recovery.repository";
import { LegalEvidenceEventRepository } from "@/features/checkout/backend/repositories/legal-evidence-event.repository";
import { PaymentAttemptRepository } from "@/features/checkout/backend/repositories/payment-attempt.repository";
import { AnalyticsConsentLedger } from "@/features/legal/backend/analytics-consent-ledger";
import { MarketingConsentLedger } from "@/features/legal/backend/marketing-consent-ledger";
import { CustomerBookedReservations } from "@/features/reservation/backend/customer-booked-reservations";
import { ReservationAccessRepository } from "@/features/reservation-access/backend/reservation-access.repository";
import { WithdrawalRepository } from "@/features/withdrawal/backend/withdrawal.repository";
import { CurrentCustomerAccount } from "./current-customer-account";
import { CustomerAccountLinkRepository } from "./customer-account-link.repository";
import { CustomerAuthentication } from "./customer-authentication.service";
import { CustomerDotyposAdapter } from "./customer-dotypos-adapter.service";

export {
  type AccountDataExportAuthority,
  type AccountDataExportFailureCode,
  AccountDataExportLimits,
  AccountDataExportLoadError,
  AccountDataExportUnavailableError,
  authorizeAccountDataExport,
} from "@deskohub/workspace-backend/features/account/backend/account-data-export-records";

/** The live authority: the browser session's standing and its account link. */
export const accountDataExportAuthorityLive = Layer.mergeAll(
  CurrentCustomerAccount.Live,
  CustomerAccountLinkRepository.Live
);

export class AccountDataExportService extends Capability {
  /**
   * The archive of the session the `CustomerAuthentication` the caller
   * provides later reads, such as a customer API request's.
   */
  static ForProvidedAuthentication = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        CurrentCustomerAccount.ForProvidedAuthentication,
        CustomerAccountLinkRepository.Live,
        CustomerDotyposAdapter.Live,
        CustomerBookedReservations.Live,
        WorkspaceReservationRepository.Live,
        Layer.mergeAll(
          PaymentAttemptRepository.Default,
          LatePaymentRecoveryRepository.Default,
          DiscountApplicationRepository.Default,
          WithdrawalRepository.Default
        ).pipe(Layer.provide(WorkspaceDatabase.Default)),
        LegalEvidenceEventRepository.Default.pipe(
          Layer.provide(WorkspaceDatabase.Default)
        ),
        AccountingStorage.Live,
        AnalyticsConsentLedger.Live,
        AccountAuthExportRecords.Default.pipe(
          Layer.provide(WorkspaceDatabase.Default)
        ),
        InvoiceEmailDeliveryRepository.Live,
        MarketingConsentLedger.Live,
        ReservationAccessRepository.Live
      )
    )
  );

  /** The archive of the browser session's account, as the website serves it. */
  static Live = this.ForProvidedAuthentication.pipe(
    Layer.provide(CustomerAuthentication.Default)
  );
}
