import {
  AccountDataExportRpcHandlers,
  AccountPageRpcHandlers,
  AccountRpcHandlers,
  AdminAccessRpcHandlers,
  AdminApiGatewayContainer,
  AdminCampaignsRpcHandlers,
  AdminCustomersRpcHandlers,
  AdminDiscountsRpcHandlers,
  AdminEmailsRpcHandlers,
  AdminInvoicesRpcHandlers,
  AdminPassesRpcHandlers,
  AdminPaymentsRpcHandlers,
  AdminReservationsRpcHandlers,
  AgentToolsGatewayContainer,
  AnalyticsWarehouseRpcHandlers,
  AvatarRpcHandlers,
  CallerContextLive,
  CapabilityRpcHandlers,
  CheckoutRpcHandlers,
  ContactRpcHandlers,
  CustomerApiGatewayContainer,
  CustomerInvoicesRpcHandlers,
  EdgeGatewayRpcHandlers,
  EmailWebhookRpcHandlers,
  GalleryRpcHandlers,
  LegalRpcHandlers,
  MobileRpcHandlers,
  PassesCheckoutRpcHandlers,
  PassesRpcHandlers,
  ReferralRpcHandlers,
  RequireCustomerLive,
  ReservationAccessRpcHandlers,
  ReservationAvailabilityRpcHandlers,
  ReservationInviteeRpcHandlers,
  ReservationInvoiceRpcHandlers,
  ReservationPricingRpcHandlers,
  SavedCardsRpcHandlers,
  WebMcpGatewayContainer,
  WebMcpRpcHandlers,
  WithdrawalRpcHandlers,
  WorkspaceBackendLive,
  WorkspaceRpcHandlers,
} from "@deskohub/workspace-backend";
import type { AgentToolViewDocuments } from "@deskohub/workspace-backend/features/agent-tools/agent-tool-view";
import { StandaloneFeatureFlagSourcesLayer } from "@deskohub/workspace-backend/features/feature-flags/backend/standalone-feature-flag-sources";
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
} from "./rpc-options";

/** The application RPC handlers, independent of the listener and bundled documents. */
export const applicationRpcRoutes =
  (documents: Layer.Layer<AgentToolViewDocuments>) =>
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
          SavedCardsRpcHandlers,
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
          Layer.provideMerge(
            Layer.mergeAll(
              WorkspaceBackendLive,
              documents,
              // Every handler decides its release switches from these.
              StandaloneFeatureFlagSourcesLayer
            )
          )
        )
      )
    );
