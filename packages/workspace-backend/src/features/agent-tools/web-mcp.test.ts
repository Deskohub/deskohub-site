import { expect, test } from "bun:test";
import { ConfigProvider, Effect, Layer } from "effect";
import { AgentTrafficEvents } from "../../shared/backend/agent-traffic/agent-traffic-events";
import { RequestBudget } from "../../shared/backend/request-budget/request-budget.service";
import { AgentToolAdmission } from "./agent-tool-admission.service";
import { serveBrowserAgentToolMcpRequest } from "./agent-tool-mcp-handler";
import { AgentToolViewDocuments } from "./agent-tool-view";

const siteOrigin = "https://workspace.example";

// The site's WebMCP client: plain JSON-RPC, no envelope or protocol header.
const siteClientRequest = () =>
  new Request(`${siteOrigin}/api/mcp/web`, {
    method: "POST",
    headers: {
      origin: siteOrigin,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });

test("serves the site client's unenveloped request under the default legacy setting", async () => {
  const response = await Effect.runPromise(
    serveBrowserAgentToolMcpRequest<never>({
      tools: [],
      request: siteClientRequest(),
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          AgentToolAdmission.admittedAtEdge,
          Layer.succeed(AgentTrafficEvents, { record: () => Effect.void }),
          Layer.succeed(AgentToolViewDocuments, new Map()),
          Layer.mock(RequestBudget, {}),
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({
              WORKSPACE_DEPLOYMENT_STAGE: "preview",
              WORKSPACE_PUBLIC_ORIGIN: siteOrigin,
            })
          )
        )
      )
    )
  );
  expect(response.status).toBe(200);
  // Reached method dispatch: no unsupported-protocol-version refusal.
  expect(await response.text()).not.toContain("-32022");
});
