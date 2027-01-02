import "./temporal";
import { WorkspaceBackendLive } from "@deskohub/workspace-backend";
import { applicationRpcRoutes } from "@deskohub/workspace-backend/application-rpc";
import { workspaceRpcOptions } from "@deskohub/workspace-backend/application-rpc-options";
import { ordinaryWorkspaceHost } from "@deskohub/workspace-backend/shared/workspace-host";
import { WorkspaceServiceRole } from "@deskohub/workspace-cloud-run/service-role";
import { Config, Effect, Layer, Schema } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { BundledAgentToolViewDocuments } from "./agent-tool-view-documents";
import {
  runWorkspaceServer,
  WorkspaceHttpServer,
  workspaceHttpRouterOptions,
} from "./http-server";
import { WorkspaceServerTelemetryLive } from "./standalone-telemetry";

/**
 * The image `test-image.sh` starts on every pull request: the application
 * RPC layers must build under Node against a migrated, empty database before
 * the API role reports healthy. Nothing deploys it.
 */
const sandbox = Layer.unwrap(
  Effect.gen(function* () {
    yield* Config.schema(
      Schema.Literal("sandbox"),
      "WORKSPACE_DEPLOYMENT_STAGE"
    );
    const role = yield* Config.schema(
      WorkspaceServiceRole,
      "WORKSPACE_SERVICE_ROLE"
    );
    const version = yield* Config.String("PROBE_BUILD_VERSION").pipe(
      Config.withDefault("dev")
    );
    return HttpRouter.serve(
      Layer.merge(
        HttpRouter.add(
          "GET",
          "/healthz",
          HttpServerResponse.json({ status: "ok", version, role })
        ),
        role === "api"
          ? applicationRpcRoutes(
              Layer.merge(WorkspaceBackendLive, BundledAgentToolViewDocuments)
            )(workspaceRpcOptions.path)
          : Layer.empty
      ),
      workspaceHttpRouterOptions
    );
  })
);

runWorkspaceServer(
  sandbox.pipe(
    Layer.provide(ordinaryWorkspaceHost),
    Layer.provide(
      Layer.merge(WorkspaceHttpServer, WorkspaceServerTelemetryLive)
    )
  )
);
