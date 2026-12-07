import "./temporal";
import {
  AccountDataExportRpcHandlers,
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
  WebMcpGatewayContainer,
  WebMcpRpcHandlers,
  WithdrawalRpcHandlers,
  WorkspaceBackendLive,
  WorkspaceRpcHandlers,
} from "@deskohub/workspace-backend";
import {
  WorkspaceRpcSerialization,
  WorkspaceRpcs,
} from "@deskohub/workspace-rpc";
import { WorkspaceContainerTelemetryLive } from "@deskohub/workspace-telemetry";
import { Layer } from "effect";
import { HttpRouter } from "effect/http";
import { RpcServer } from "effect/rpc";
import { BundledAgentToolViewDocuments } from "./agent-tool-view-documents";
import {
  runWorkspaceServer,
  WorkspaceHttpServer,
  workspaceHttpRouterOptions,
} from "./http-server";
import { workspaceRoutes } from "./routes";
import {
  privateRpcResponses,
  type WorkspaceRpcPath,
  workspaceRpcOptions,
} from "./rpc-options";

const apiRoutes = (path: WorkspaceRpcPath) =>
  RpcServer.layerHttp({
    ...workspaceRpcOptions,
    path,
    group: WorkspaceRpcs,
  }).pipe(
    Layer.provide(privateRpcResponses),
    Layer.provide(
      Layer.mergeAll(
        WorkspaceRpcHandlers,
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
        Layer.provideMerge(
          Layer.merge(WorkspaceBackendLive, BundledAgentToolViewDocuments)
        )
      )
    )
  );

runWorkspaceServer(
  HttpRouter.serve(workspaceRoutes(apiRoutes), workspaceHttpRouterOptions).pipe(
    Layer.provide(
      Layer.merge(WorkspaceHttpServer, WorkspaceContainerTelemetryLive)
    )
  )
);
