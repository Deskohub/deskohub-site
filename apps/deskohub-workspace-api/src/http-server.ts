import { createServer } from "node:http";
import { OrdinaryHostHasPreviewSettings } from "@deskohub/workspace-backend/shared/workspace-host";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { Cause, Config, Console, Effect, Layer, Schema } from "effect";

const ListenPort = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 65535 })
);

export const WorkspaceHttpServer = NodeHttpServer.layerConfig(createServer, {
  host: Config.String("WORKSPACE_DEPLOYMENT_STAGE").pipe(
    Config.withDefault(""),
    Config.map((stage) => (stage === "development" ? "127.0.0.1" : "0.0.0.0"))
  ),
  port: Config.schema(ListenPort, "PORT").pipe(Config.withDefault(8080)),
});

export const workspaceHttpRouterOptions = { disableLogger: true };

/** Other failures may quote a setting's value, so only this one is explained. */
const startupFailure = <E>(cause: Cause.Cause<E>) => {
  const error = Cause.squash(cause);
  return error instanceof OrdinaryHostHasPreviewSettings
    ? `Workspace API startup failed: ${error.message}`
    : "Workspace API startup failed";
};

export const runWorkspaceServer = <A, E>(server: Layer.Layer<A, E, never>) =>
  NodeRuntime.runMain(
    Layer.launch(server).pipe(
      Effect.tapCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Console.error(startupFailure(cause))
      )
    ),
    { disableErrorReporting: true }
  );
