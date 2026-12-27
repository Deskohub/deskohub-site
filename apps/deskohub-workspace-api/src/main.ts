import "./temporal";
import { Layer } from "effect";
import { HttpRouter } from "effect/http";
import { BundledAgentToolViewDocuments } from "./agent-tool-view-documents";
import { applicationRpcRoutes } from "./application-rpc";
import {
  runWorkspaceServer,
  WorkspaceHttpServer,
  workspaceHttpRouterOptions,
} from "./http-server";
import { workspaceRoutes } from "./routes";
import { WorkspaceServerTelemetryLive } from "./standalone-telemetry";

const apiRoutes = applicationRpcRoutes(BundledAgentToolViewDocuments);

runWorkspaceServer(
  HttpRouter.serve(workspaceRoutes(apiRoutes), workspaceHttpRouterOptions).pipe(
    Layer.provide(
      Layer.merge(WorkspaceHttpServer, WorkspaceServerTelemetryLive)
    )
  )
);
