import { expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { ConfigProvider, Effect, Layer, Option } from "effect";
import { WorkspaceDatabase } from "../../db/database.service";
import {
  databaseClient,
  databasePostgresLayer,
} from "../../db/database-client";
import { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import { previewExternalProviders } from "../../shared/preview-external-providers";
import {
  bindingFor,
  observingConfig,
  runtimeFor,
  runtimeSettingsFor,
} from "../../shared/preview-runtime.test-utils";
import { StandaloneBackendHost } from "../../standalone-backend-host";
import { ContainerAuthGateway } from "../account/auth/container-auth";
import { CustomerAgentTokenAuthority } from "../account/backend/auth/customer-agent-authorization.service";
import { CustomerAgentClientDirectory } from "../account/backend/auth/customer-agent-client-directory.service";
import type { CustomerContainerServices } from "../customer-api/customer-container-services";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { rejectEventStreams } from "./agent-tool-mcp-handler";
import { AgentToolViewDocuments } from "./agent-tool-view";
import { AgentToolsGatewayContainer } from "./agent-tools-container";
import { AgentToolsGateway } from "./agent-tools-gateway";

/** What the container's process provides; providers build per request. */
type Allowed =
  | ContainerAuthGateway
  | CustomerContainerServices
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

interface ToolCall {
  readonly name: string;
  readonly arguments: Record<string, never>;
}

const mcpPost = (id: number, method: string, params?: ToolCall) =>
  new Request("https://workspace.example.test/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: params ?? {} }),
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

const resource = "https://workspace.example.test/api/mcp";

/** The gateway with synthetic services, signed in by any bearer token. */
const syntheticGateway = () => {
  const accountId = "synthetic-account";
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
            StandaloneBackendHost,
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
  return { gateway, validatedToken: () => validatedToken };
};

const configNames = [
  "WORKSPACE_DEPLOYMENT_STAGE",
  "WORKSPACE_PUBLIC_ORIGIN",
  "CHECKOUT_PAY_STATE_KEYS",
  "GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID",
];

/** Runs `work` with only `settings` of the settings above in `process.env`. */
const withEnvironment = async <A>(
  settings: Readonly<Record<string, string>>,
  work: () => Promise<A>
): Promise<A> => {
  const previous = configNames.map((name) => process.env[name]);
  for (const name of configNames) delete process.env[name];
  Object.assign(process.env, settings);
  try {
    return await work();
  } finally {
    for (const [index, name] of configNames.entries()) {
      const value = previous[index];
      if (value !== undefined) process.env[name] = value;
      else delete process.env[name];
    }
  }
};

const settings = {
  WORKSPACE_DEPLOYMENT_STAGE: "development",
  WORKSPACE_PUBLIC_ORIGIN: new URL(resource).origin,
};

const authenticated = (request: Request) => {
  request.headers.set("authorization", "Bearer synthetic-token");
  return request;
};

test("serves an authenticated MCP tool listing without checkout or calendar configuration", async () => {
  const { gateway, validatedToken } = syntheticGateway();
  const result = await withEnvironment(settings, async () => {
    const handler = await Effect.runPromise(gateway);
    if (handler === null) throw new Error("expected an MCP handler");
    const response = await handler(authenticated(mcpPost(1, "tools/list")));
    return { status: response.status, text: await response.text() };
  });
  expect(result.status).toBe(200);
  expect(result.text).toContain('"name":"list_my_reservations"');
  expect(validatedToken()).toBe("synthetic-token");
});

test("a tool call reads its settings from the configuration the gateway was built with", async () => {
  const reads: string[] = [];
  const provider = ConfigProvider.fromUnknown(settings);
  const recording = ConfigProvider.make((path) => {
    reads.push(path.join("."));
    return provider.load(path);
  });
  const { gateway, validatedToken } = syntheticGateway();
  const status = await withEnvironment({}, async () => {
    const handler = await Effect.runPromise(
      Effect.provideService(gateway, ConfigProvider.ConfigProvider, recording)
    );
    if (handler === null) throw new Error("expected an MCP handler");
    // Only what the call itself reads counts.
    reads.length = 0;
    const response = await handler(
      authenticated(
        mcpPost(1, "tools/call", {
          name: "list_my_reservations",
          arguments: {},
        })
      )
    );
    await response.text();
    return response.status;
  });
  expect(status).toBe(200);
  expect(reads).not.toEqual([]);
  expect(validatedToken()).toBe("synthetic-token");
});

test("MCP lists passes from each installed preview's own overrides without looking up remote flag definitions", async () => {
  const preview = async (prNumber: number, passes: boolean) => {
    const runtime = runtimeFor(prNumber);
    const config = observingConfig({
      ...settings,
      ...runtimeSettingsFor(runtime),
      POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({ cowork_passes: passes }),
    });
    const handler = await Effect.runPromise(
      syntheticGateway().gateway.pipe(
        Effect.provide(
          Layer.merge(
            previewExternalProviders({
              role: "api",
              binding: bindingFor(runtime),
            }),
            config.layer
          )
        )
      )
    );
    if (!handler) throw new Error("expected an MCP handler");
    return async () => {
      const response = await handler(authenticated(mcpPost(1, "tools/list")));
      expect(response.status).toBe(200);
      const listing = await response.text();
      expect(listing).toContain('"name":"list_my_reservations"');
      expect(listing.includes('"name":"list_passes"')).toBe(passes);
      expect(
        config.observedConfigKeys.has("POSTHOG_FEATURE_FLAG_OVERRIDES")
      ).toBe(true);
      expect(config.observedConfigKeys.has("POSTHOG_API_KEY")).toBe(false);
      expect(config.observedConfigKeys.has("POSTHOG_PROJECT_ID")).toBe(false);
    };
  };
  const [enabled, disabled] = await Promise.all([
    preview(1878, true),
    preview(18780, false),
  ]);
  await Promise.all([enabled(), disabled()]);
  await disabled();
  await enabled();
});
