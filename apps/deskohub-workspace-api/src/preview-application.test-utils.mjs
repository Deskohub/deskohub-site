import { randomBytes } from "node:crypto";
import { AgentToolViewDocuments } from "@deskohub/workspace-backend/features/agent-tools/agent-tool-view";
import { Layer } from "effect";
import { HttpRouter } from "effect/http";
import { applicationRpcRoutes } from "./application-rpc.ts";
import { previewServiceStartup } from "./preview-service-startup.ts";
import { publishedRuntime } from "./preview-task-worker.test-utils.mjs";

// Exercise the application from the controller record and its actual API
// revision. Model the signing setup separately, with a new value per PR.
export async function publishedApplication(mock,options) {
  const {expected, record, env, databaseUrl, runtime} = await publishedRuntime(mock, options);
  const apiRoutes = applicationRpcRoutes(Layer.succeed(AgentToolViewDocuments, new Map()));
  const routes = previewServiceStartup({
    role: "api", binding: record.slice(), databaseUrl, apiRoutes,
    env: { ...runtime("api"), BETTER_AUTH_SECRETS: "1:" + randomBytes(32).toString("base64url") },
  });
  return {
    ...HttpRouter.toWebHandler(routes, { disableLogger: true }),
    expected,
    frontend: {binding: record, env, databaseUrl}
  };
}
