import {
  WorkspaceRpcSerialization,
  WorkspaceRpcs,
} from "@deskohub/workspace-rpc";
import { Layer } from "effect";
import { RpcServer } from "effect/rpc";
import {
  privateRpcResponses,
  type WorkspaceRpcPath,
  workspaceRpcOptions,
} from "./application-rpc-options";
import { EdgeGatewayRpcHandlers } from "./edge-gateway-handlers";
import { EmailWebhookRpcHandlers } from "./email-webhook-handlers";
import { AccountDataExportRpcHandlers } from "./features/account/account-data-export-rpc-handlers";
import { AccountPageRpcHandlers } from "./features/account/account-page-rpc-handlers";
import { AccountRpcHandlers } from "./features/account/account-rpc-handlers";
import type {
  ContainerAccountReaders,
  ContainerAuthGateway,
} from "./features/account/auth/container-auth";
import { RequireCustomerLive } from "./features/account/auth/rpc-session";
import { AvatarRpcHandlers } from "./features/account/avatar-rpc-handlers";
import { CustomerInvoicesRpcHandlers } from "./features/account/customer-invoices-rpc-handlers";
import { AdminInvoicesRpcHandlers } from "./features/accounting/admin/admin-invoices-rpc-handlers";
import { ReservationInvoiceRpcHandlers } from "./features/accounting/reservation-invoice-rpc-handlers";
import { AdminApiGatewayContainer } from "./features/admin-cli/admin-api-container";
import { AdminCustomersRpcHandlers } from "./features/administration/admin-customers-rpc-handlers";
import { AdminPaymentsRpcHandlers } from "./features/administration/admin-payments-rpc-handlers";
import { AdminReservationsRpcHandlers } from "./features/administration/admin-reservations-rpc-handlers";
import { AdminAccessRpcHandlers } from "./features/administrators/admin-access-rpc-handlers";
import type { AgentToolViewDocuments } from "./features/agent-tools/agent-tool-view";
import { AgentToolsGatewayContainer } from "./features/agent-tools/agent-tools-container";
import { WebMcpGatewayContainer } from "./features/agent-tools/web-mcp-container";
import { WebMcpRpcHandlers } from "./features/agent-tools/web-mcp-rpc-handlers";
import { AnalyticsWarehouseRpcHandlers } from "./features/analytics-warehouse/dotypos-customer-source-rpc-handlers";
import { CheckoutRpcHandlers } from "./features/checkout/checkout-rpc-handlers";
import { ContactRpcHandlers } from "./features/contact/contact-rpc-handlers";
import { CustomerApiGatewayContainer } from "./features/customer-api/customer-api-container";
import type { CustomerContainerServices } from "./features/customer-api/customer-container-services";
import { AdminDiscountsRpcHandlers } from "./features/discounts/admin/admin-discounts-rpc-handlers";
import { AdminCampaignsRpcHandlers } from "./features/email-campaigns/admin-campaigns-rpc-handlers";
import { AdminEmailsRpcHandlers } from "./features/email-campaigns/admin-emails-rpc-handlers";
import type { CampaignUnsubscribeService } from "./features/email-campaigns/backend/campaign-unsubscribe.service";
import { HostFeatureFlagSourcesLayer } from "./features/feature-flags/backend/host-feature-flag-sources";
import { GalleryRpcHandlers } from "./features/gallery/gallery-rpc-handlers";
import { LegalRpcHandlers } from "./features/legal/legal-rpc-handlers";
import { MobileRpcHandlers } from "./features/mobile/mobile-rpc-handlers";
import { AdminPassesRpcHandlers } from "./features/passes/admin/admin-passes-rpc-handlers";
import { PassesCheckoutRpcHandlers } from "./features/passes/passes-checkout-rpc-handlers";
import { PassesRpcHandlers } from "./features/passes/passes-rpc-handlers";
import { ReferralRpcHandlers } from "./features/referrals/referral-rpc-handlers";
import { ReservationAccessRpcHandlers } from "./features/reservation/access-rpc-handlers";
import { ReservationAvailabilityRpcHandlers } from "./features/reservation/availability-rpc-handlers";
import { ReservationPricingRpcHandlers } from "./features/reservation/pricing-rpc-handlers";
import { ReservationInviteeRpcHandlers } from "./features/reservation-invitees/invitee-rpc-handlers";
import { WithdrawalRpcHandlers } from "./features/withdrawal/withdrawal-rpc-handlers";
import {
  CallerContextLive,
  CapabilityRpcHandlers,
  WorkspaceRpcHandlers,
} from "./workspace-rpc-handlers";

/**
 * What a process supplies to serve the application RPCs: its database and
 * lock, queue, flag sources, sign-in and bundled documents. Better Auth's
 * session, agent and deletion authorities are optional and read from the same
 * context; without them the RPCs that need one answer as unavailable.
 */
export type ApplicationRpcHost =
  | CustomerContainerServices
  | CampaignUnsubscribeService
  | ContainerAuthGateway
  | ContainerAccountReaders
  | AgentToolViewDocuments;

/** The application RPC handlers over the services of the process serving them. */
export const applicationRpcRoutes =
  <E, R>(host: Layer.Layer<ApplicationRpcHost, E, R>) =>
  (path: WorkspaceRpcPath) =>
    RpcServer.layerHttp({
      ...workspaceRpcOptions,
      path,
      group: WorkspaceRpcs,
    }).pipe(
      Layer.provide(privateRpcResponses),
      Layer.provide(
        Layer.mergeAll(
          WorkspaceRpcHandlers,
          AccountPageRpcHandlers,
          AccountRpcHandlers,
          AccountDataExportRpcHandlers,
          AdminAccessRpcHandlers,
          AdminCampaignsRpcHandlers,
          AdminCustomersRpcHandlers,
          AdminDiscountsRpcHandlers,
          AdminPassesRpcHandlers,
          AdminInvoicesRpcHandlers,
          AdminEmailsRpcHandlers,
          AdminPaymentsRpcHandlers,
          AdminReservationsRpcHandlers,
          AnalyticsWarehouseRpcHandlers,
          AvatarRpcHandlers,
          CustomerInvoicesRpcHandlers,
          CapabilityRpcHandlers,
          CheckoutRpcHandlers,
          EmailWebhookRpcHandlers,
          ContactRpcHandlers,
          EdgeGatewayRpcHandlers,
          GalleryRpcHandlers,
          WebMcpRpcHandlers,
          LegalRpcHandlers,
          MobileRpcHandlers,
          PassesCheckoutRpcHandlers,
          PassesRpcHandlers,
          WithdrawalRpcHandlers,
          ReferralRpcHandlers,
          RequireCustomerLive,
          ReservationAccessRpcHandlers,
          ReservationInviteeRpcHandlers,
          ReservationAvailabilityRpcHandlers,
          ReservationInvoiceRpcHandlers,
          ReservationPricingRpcHandlers,
          CallerContextLive,
          WorkspaceRpcSerialization
        )
      ),
      Layer.provide(
        Layer.mergeAll(
          CustomerApiGatewayContainer,
          AgentToolsGatewayContainer,
          AdminApiGatewayContainer,
          WebMcpGatewayContainer
        ).pipe(
          // Shared policies that take no typed host read the sources from here.
          Layer.provideMerge(HostFeatureFlagSourcesLayer),
          Layer.provideMerge(host)
        )
      )
    );
