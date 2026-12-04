import { expect, test } from "bun:test";
import { Effect, Layer, Option } from "effect";
import { WorkspaceDatabase } from "../../db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import { ContainerAuthGateway } from "../account/auth/container-auth";
import { CustomerAgentTokenAuthority } from "../account/backend/auth/customer-agent-authorization.service";
import { CustomerAgentClientDirectory } from "../account/backend/auth/customer-agent-client-directory.service";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { AgentToolViewDocuments } from "./agent-tool-view";
import {
  AgentToolsGatewayContainer,
  rejectEventStreams,
} from "./agent-tools-container";
import { AgentToolsGateway } from "./agent-tools-gateway";

/** What the container's process provides; providers build per request. */
type Allowed =
  | ContainerAuthGateway
  | WorkspaceDatabase
  | WorkspaceDatabaseAdvisoryLock
  | ReviewAccounts
  | AgentToolViewDocuments;

const onlyAllowed: [Layer.Services<typeof AgentToolsGatewayContainer>] extends [
  Allowed,
]
  ? true
  : false = true;

test("importing the agent tools gateway builds nothing", () => {
  expect(onlyAllowed).toBe(true);
  expect(Layer.isLayer(AgentToolsGatewayContainer)).toBe(true);
});

const mcpPost = (id: number, method: string) =>
  new Request("https://workspace.example.test/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: {} }),
  });

test("both gateway containers refuse a subscriptions/listen stream", async () => {
  const rejection = await Effect.runPromise(
    rejectEventStreams(mcpPost(7, "subscriptions/listen"))
  );
  if (Option.isNone(rejection)) throw new Error("expected a rejection");
  expect(rejection.value.status).toBe(404);
  expect(await rejection.value.json()).toEqual({
    jsonrpc: "2.0",
    id: 7,
    error: { code: -32601, message: "Method not found: subscriptions/listen" },
  });
});

test("a tools/call reaches the MCP server", async () => {
  const rejection = await Effect.runPromise(
    rejectEventStreams(mcpPost(1, "tools/call"))
  );
  expect(Option.isNone(rejection)).toBe(true);
});

test("builds the MCP gateway with local OAuth client lookup before providers are configured", async () => {
  const handler = await Effect.runPromise(
    AgentToolsGateway.pipe(
      Effect.provide(
        AgentToolsGatewayContainer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(WorkspaceDatabase, {
                get db(): never {
                  throw new Error(
                    "The gateway read the database while booting"
                  );
                },
                transaction: () =>
                  Effect.die("The gateway used the database while booting"),
              }),
              Layer.mock(WorkspaceDatabaseAdvisoryLock, {}),
              Layer.mock(ReviewAccounts, {}),
              Layer.succeed(AgentToolViewDocuments, new Map()),
              Layer.succeed(ContainerAuthGateway, {
                publicOrigin: "https://workspace.example.test",
                handler: async () => new Response(null, { status: 404 }),
                isTrustedOrigin: async () => false,
              }),
              Layer.succeed(CustomerAgentTokenAuthority, {
                resource: "https://workspace.example.test/api/mcp",
                validateAccessToken: async () => null,
                findUser: async () => null,
              }),
              Layer.mock(CustomerAgentClientDirectory, {})
            )
          )
        )
      )
    )
  );
  expect(handler).toBeInstanceOf(Function);
});
