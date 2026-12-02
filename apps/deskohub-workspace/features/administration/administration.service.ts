import { RestoredInvoicePlans } from "@deskohub/workspace-backend/features/accounting/backend/restored-invoice-plan";
import { AdministrationService as Administration } from "@deskohub/workspace-backend/features/administration/administration.service";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { ReservationAuthorDirectory } from "@/features/account";
import { AccountingStorage } from "@/features/accounting/backend/accounting-storage";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { PaymentAdministrationService } from "./payment-administration.service";
import { PostHogReservationHistory } from "./posthog-reservation-history";

export type {
  AdministrationBookingDetail,
  AdministrationBookingListInput,
  AdministrationBookingPage,
} from "@deskohub/workspace-backend/features/administration/administration-booking-reads";
export type {
  AdministrationCustomerActivity,
  AdministrationCustomerExportInput,
  AdministrationCustomerListInput,
  AdministrationCustomerMarketingConsent,
  AdministrationCustomerReservationActivity,
  AdministrationCustomerReservationActivityCategory,
  AdministrationCustomerTransaction,
} from "@deskohub/workspace-backend/features/administration/administration-customer-reads";
export {
  type AdministrationOverview,
  type AdministrationOverviewMetric,
  type AdministrationOverviewSource,
  getAdministrationReservationOverview,
} from "@deskohub/workspace-backend/features/administration/administration-overview-reads";
export type {
  AdministrationBookingSummary,
  AdministrationCustomerSummary,
  AdministrationPaymentAttempt,
  AdministrationReservationActivity,
  AdministrationReservationActivityDate,
  AdministrationReservationSummary,
} from "@deskohub/workspace-backend/features/administration/administration-read-core";
export type {
  AdministrationReservationAccessGrant,
  AdministrationReservationDetail,
  AdministrationReservationExportInput,
  AdministrationReservationListInput,
  AdministrationReservationPage,
  AdministrationTimelineItem,
} from "@deskohub/workspace-backend/features/administration/administration-reservation-reads";

/** Administration reads, wired to the workspace app's adapters. */
export class AdministrationService extends Administration {
  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        WorkspaceDatabase.Default,
        WorkspaceDotyposLayer,
        WorkspaceReservationRepository.Live,
        PaymentAdministrationService.Live,
        PostHogReservationHistory.Live,
        ReservationAuthorDirectory.Live,
        RestoredInvoicePlans.Default.pipe(Layer.provide(AccountingStorage.Live))
      )
    )
  );
}
