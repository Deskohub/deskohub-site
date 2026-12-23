import { expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { Effect, Layer, Option } from "effect";
import { WorkspaceDatabase } from "../../db/database.service";
import {
  databaseClient,
  databasePostgresLayer,
} from "../../db/database-client";
import { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import { ContainerAuthGateway } from "../account/auth/container-auth";
import { CustomerAgentTokenAuthority } from "../account/backend/auth/customer-agent-authorization.service";
import { CustomerAgentClientDirectory } from "../account/backend/auth/customer-agent-client-directory.service";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { rejectEventStreams } from "./agent-tool-mcp-handler";
import { AgentToolViewDocuments } from "./agent-tool-view";
import { AgentToolsGatewayContainer } from "./agent-tools-container";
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

test("refuses a subscriptions/listen stream", async () => {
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

test("serves an authenticated MCP tool listing without checkout or calendar configuration", async () => {
  const accountId = "synthetic-account";
  const resource = "https://workspace.example.test/api/mcp";
  let validatedToken: string | undefined;
  const gateway = AgentToolsGateway.pipe(
    Effect.provide(
      AgentToolsGatewayContainer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.effect(
              WorkspaceDatabase,
              Effect.map(databaseClient, WorkspaceDatabase.make)
            ).pipe(
              Layer.provide(
                databasePostgresLayer({
                  connectionString: "postgres://127.0.0.1:1/synthetic",
                  maxConnections: 1,
                  applicationName: "agent-tools-container-test",
                })
              )
            ),
            Layer.mock(WorkspaceDatabaseAdvisoryLock, {}),
            Layer.mock(ReviewAccounts, {}),
            Layer.succeed(AgentToolViewDocuments, new Map()),
            Layer.succeed(ContainerAuthGateway, {
              publicOrigin: "https://workspace.example.test",
              handler: async () => new Response(null, { status: 404 }),
              isTrustedOrigin: async () => false,
            }),
            Layer.succeed(CustomerAgentTokenAuthority, {
              resource,
              validateAccessToken: async (token) => {
                validatedToken = token;
                return {
                  active: true,
                  sub: accountId,
                  client_id: "https://client.example.test/metadata.json",
                  scope: "reservations:read",
                  aud: resource,
                };
              },
              findUser: async () => ({
                id: accountId,
                email: testEmailAddress("agent-tools-container"),
                emailVerified: true,
                name: "Synthetic Account",
                createdAt: new Date(0),
                updatedAt: new Date(0),
              }),
            }),
            Layer.mock(CustomerAgentClientDirectory, {})
          )
        )
      )
    )
  );
  const request = mcpPost(1, "tools/list");
  request.headers.set("authorization", "Bearer synthetic-token");
  const configNames = [
    "WORKSPACE_DEPLOYMENT_STAGE",
    "WORKSPACE_PUBLIC_ORIGIN",
    "CHECKOUT_PAY_STATE_KEYS",
    "GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID",
  ];
  const previous = configNames.map((name) => process.env[name]);
  for (const name of configNames) delete process.env[name];
  process.env.WORKSPACE_DEPLOYMENT_STAGE = "development";
  process.env.WORKSPACE_PUBLIC_ORIGIN = new URL(resource).origin;
  try {
    const result = await Effect.runPromise(
      gateway.pipe(
        Effect.flatMap((handler) =>
          Effect.promise(async () => {
            if (handler === null) throw new Error("expected an MCP handler");
            const response = await handler(request);
            return { status: response.status, text: await response.text() };
          })
        )
      )
    );
    expect(result.status).toBe(200);
    expect(result.text).toContain('"name":"list_my_reservations"');
    expect(validatedToken).toBe("synthetic-token");
  } finally {
    for (const [index, name] of configNames.entries()) {
      const value = previous[index];
      if (value !== undefined) process.env[name] = value;
      else delete process.env[name];
    }
  }
});
