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
  WorkspaceSandboxFixture,
  WorkspaceSandboxFixtureLive,
} from "@deskohub/workspace-backend/sandbox";
import {
  ProbeIdentity,
  ProbeLog,
  probeHandlers,
  probeServerWith,
} from "@deskohub/workspace-cloud-run/sandbox-probe";
import { SandboxEmailPreferencesRpcs } from "@deskohub/workspace-cloud-run/sandbox-probe/email-preferences";
import {
  ProbeRejected,
  SandboxProbeRpcs,
} from "@deskohub/workspace-cloud-run/sandbox-probe/rpcs";
import {
  WorkspaceRpcSerialization,
  WorkspaceRpcs,
} from "@deskohub/workspace-rpc";
import { WorkspaceContainerTelemetryLive } from "@deskohub/workspace-telemetry";
import { Config, Effect, Layer, Schema } from "effect";
import { RpcServer } from "effect/rpc";
import { BundledAgentToolViewDocuments } from "./agent-tool-view-documents";
import { runWorkspaceServer, WorkspaceHttpServer } from "./http-server";
import { rejectPreviewGeneration } from "./routes";
import { privateRpcResponses, workspaceRpcOptions } from "./rpc-options";

const fixtureHandlers = SandboxEmailPreferencesRpcs.toLayer(
  Effect.gen(function* () {
    const fixture = yield* WorkspaceSandboxFixture;
    return SandboxEmailPreferencesRpcs.of({
      "Probe.issueUnsubscribeToken": () =>
        fixture
          .issue()
          .pipe(
            Effect.catchDefect(() =>
              Effect.fail(
                new ProbeRejected({ reason: "fixture issuance failed" })
              )
            )
          ),
    });
  })
).pipe(Layer.provide(WorkspaceSandboxFixtureLive));

const rpcRoutes = RpcServer.layerHttp({
  ...workspaceRpcOptions,
  group: WorkspaceRpcs.merge(SandboxProbeRpcs, SandboxEmailPreferencesRpcs),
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
      WorkspaceRpcSerialization,
      probeHandlers,
      fixtureHandlers
    )
  ),
  Layer.provide(
    Layer.merge(
      Layer.mergeAll(
        CustomerApiGatewayContainer,
        AgentToolsGatewayContainer,
        AdminApiGatewayContainer,
        WebMcpGatewayContainer
      ).pipe(
        Layer.provideMerge(
          Layer.merge(WorkspaceBackendLive, BundledAgentToolViewDocuments)
        )
      ),
      rejectPreviewGeneration
    )
  )
);

const sandbox = Layer.unwrap(
  Effect.gen(function* () {
    yield* Config.schema(
      Schema.Literal("sandbox"),
      "WORKSPACE_DEPLOYMENT_STAGE"
    );
    return probeServerWith(rpcRoutes);
  })
);

runWorkspaceServer(
  sandbox.pipe(
    Layer.provide(
      Layer.mergeAll(
        WorkspaceHttpServer,
        ProbeIdentity.Default,
        ProbeLog.Default,
        WorkspaceContainerTelemetryLive
      )
    )
  )
);
