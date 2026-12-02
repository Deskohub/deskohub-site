import "./temporal";
import {
  AccountDataExportRpcHandlers,
  AccountRpcHandlers,
  AdminAccessRpcHandlers,
  AdminCustomersRpcHandlers,
  AdminEmailsRpcHandlers,
  AdminPaymentsRpcHandlers,
  AgentToolsGatewayContainer,
  AvatarRpcHandlers,
  CallerContextLive,
  CapabilityRpcHandlers,
  CheckoutRpcHandlers,
  CustomerApiGatewayContainer,
  CustomerInvoicesRpcHandlers,
  EdgeGatewayRpcHandlers,
  GalleryRpcHandlers,
  LegalRpcHandlers,
  MobileRpcHandlers,
  PassesCheckoutRpcHandlers,
  PassesRpcHandlers,
  ReferralRpcHandlers,
  RequireCustomerLive,
  ReservationAccessRpcHandlers,
  ReservationAvailabilityRpcHandlers,
  ReservationInvoiceRpcHandlers,
  ReservationPricingRpcHandlers,
  WebMcpGatewayContainer,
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
        AdminCustomersRpcHandlers,
        AdminEmailsRpcHandlers,
        AdminPaymentsRpcHandlers,
        AvatarRpcHandlers,
        CustomerInvoicesRpcHandlers,
        CapabilityRpcHandlers,
        CheckoutRpcHandlers,
        EdgeGatewayRpcHandlers,
        GalleryRpcHandlers,
        LegalRpcHandlers,
        MobileRpcHandlers,
        PassesCheckoutRpcHandlers,
        PassesRpcHandlers,
        WithdrawalRpcHandlers,
        ReferralRpcHandlers,
        RequireCustomerLive,
        ReservationAccessRpcHandlers,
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
