import {
  AdminCliAdministrationApiHandlers,
  AdminCliApiHandlers,
  CliBearerAuthenticationLive,
  CliSessionAdministrationAuthenticationLive,
  makeWorkspaceAdminApiLayer,
} from "@deskohub/workspace-backend/features/admin-cli/workspace-admin-api";
import { calendarExpressionPhrasingLayer } from "@deskohub/workspace-backend/features/email-campaigns/backend/calendar-expression-phrasing";
import { PassChangeAdministration } from "@deskohub/workspace-backend/features/passes/admin/pass-change-administration.service";
import { Layer } from "effect";
import { StandaloneAccessCodeAdministration } from "@/features/access-codes";
import { InvoiceAdministrationService } from "@/features/accounting/admin/invoice-administration.service";
import { AdministrationService } from "@/features/administration/administration.service";
import { AdministrationCustomerDirectory } from "@/features/administration/customer-directory.service";
import { ReservationAccessAdministration } from "@/features/administration/reservation-access-administration.service";
import { ReservationAdministrationService } from "@/features/administration/reservation-administration.service";
import {
  AdministratorRoster,
  LegacyAdministratorBackfill,
} from "@/features/administrators";
import { AccountRoleGrants } from "@/features/administrators/backend/account-role-grants.service";
import { DiscountAdministration } from "@/features/discounts/admin/discount-administration.service";
import { DiscountMutationSettlement } from "@/features/discounts/admin/discount-operations.service";
import { CampaignOperations } from "@/features/email-campaigns/backend/campaign-operations.service";
import { PassWithdrawalAdministration } from "@/features/passes/admin/pass-withdrawals-transport.server";
import { SharedAvailabilityInventoryLive } from "@/features/reservation/backend/availability-inventory-cache.server";
import { ReservationProductDetailsBackfill } from "@/features/reservation/backend/reservation-product-details-backfill.service";
import { WithdrawalService } from "@/features/withdrawal/backend/withdrawal.service";
import { VercelQueuePublisher } from "@/shared/backend/queue/vercel-queue-publisher";
import { toWorkspaceWebHandler } from "@/shared/backend/workspace-effect";
import { AdministrationActionLog } from "./administration-action-log.service";
import { AdministrationRequestLedger } from "./administration-request-ledger.service";
import { CliAuthentication } from "./cli-authentication.service";
import { CliAuthenticationAdmission } from "./cli-authentication-admission.service";
import { CliClientCompatibilityLive } from "./cli-client-version";

export {
  AdminCliAdministrationApiHandlers,
  AdminCliApiHandlers,
  CliBearerAuthenticationLive,
  CliSessionAdministrationAuthenticationLive,
  makeWorkspaceAdminApiLayer,
};

/** The Workspace services behind the administration API. */
export const provideWorkspaceAdminApiServices = <A, E, R>(
  layer: Layer.Layer<A, E, R>
) =>
  layer.pipe(
    Layer.provide(AdministrationService.Live),
    Layer.provide(ReservationAdministrationService.Live),
    Layer.provide(
      Layer.mergeAll(
        PassChangeAdministration.Live,
        PassWithdrawalAdministration.Live,
        WithdrawalService.Live
      )
    ),
    Layer.provide(ReservationProductDetailsBackfill.Live),
    Layer.provide(AdministratorRoster.Live),
    Layer.provide(LegacyAdministratorBackfill.Live),
    Layer.provide(ReservationAccessAdministration.Live),
    Layer.provide(
      Layer.mergeAll(
        DiscountAdministration.Live,
        DiscountMutationSettlement.Live
      )
    ),
    Layer.provide(AccountRoleGrants.Live),
    Layer.provide(AdministrationCustomerDirectory.Live),
    Layer.provide(InvoiceAdministrationService.Live),
    Layer.provide(StandaloneAccessCodeAdministration.Live),
    Layer.provide(AdministrationRequestLedger.Live),
    Layer.provide(AdministrationActionLog.Live),
    Layer.provide(CampaignOperations.Live),
    Layer.provide(calendarExpressionPhrasingLayer),
    Layer.provide(SharedAvailabilityInventoryLive),
    Layer.provide(VercelQueuePublisher),
    Layer.provide(CliAuthenticationAdmission.Live),
    Layer.provide(CliAuthentication.Live)
  );

export const handleWorkspaceAdminApiRequest = toWorkspaceWebHandler(
  provideWorkspaceAdminApiServices(
    makeWorkspaceAdminApiLayer({
      authentication: CliSessionAdministrationAuthenticationLive,
      sessionAuthentication: CliBearerAuthenticationLive,
      clientCompatibility: CliClientCompatibilityLive,
    })
  )
);
