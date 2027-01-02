import "./temporal";
import { WorkspaceBackendLive } from "@deskohub/workspace-backend";
import { applicationRpcRoutes } from "@deskohub/workspace-backend/application-rpc";
import { Layer } from "effect";
import { HttpRouter } from "effect/http";
import { BundledAgentToolViewDocuments } from "./agent-tool-view-documents";
import {
  runWorkspaceServer,
  WorkspaceHttpServer,
  workspaceHttpRouterOptions,
} from "./http-server";
import { workspaceRoutes } from "./routes";
import { WorkspaceServerTelemetryLive } from "./standalone-telemetry";

const apiRoutes = applicationRpcRoutes(
  Layer.merge(WorkspaceBackendLive, BundledAgentToolViewDocuments)
);

runWorkspaceServer(
  HttpRouter.serve(workspaceRoutes(apiRoutes), workspaceHttpRouterOptions).pipe(
    Layer.provide(
      Layer.merge(WorkspaceHttpServer, WorkspaceServerTelemetryLive)
    )
  )
);
