import { StandaloneBackendHost } from "@deskohub/workspace-backend/standalone-backend-host";
import "@/shared/testing/workspace-test-env";

import { expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { CliSessionId } from "@deskohub/workspace-admin-api";
import { ContainerAuthGateway } from "@deskohub/workspace-backend/features/account/auth/container-auth";
import { CustomerAgentTokenAuthority } from "@deskohub/workspace-backend/features/account/backend/auth/customer-agent-authorization.service";
import { CustomerAgentClientDirectory } from "@deskohub/workspace-backend/features/account/backend/auth/customer-agent-client-directory.service";
import { AgentToolViewDocuments } from "@deskohub/workspace-backend/features/agent-tools/agent-tool-view";
import { AgentToolsGatewayContainer } from "@deskohub/workspace-backend/features/agent-tools/agent-tools-container";
import { AgentToolsGateway } from "@deskohub/workspace-backend/features/agent-tools/agent-tools-gateway";
import { ReviewAccounts } from "@deskohub/workspace-backend/features/review-accounts/backend/review-accounts.repository";
import { recordServerSpans } from "@deskohub/workspace-backend/shared/recording-tracer.test-utils";
import { administrationAgentScope } from "@deskohub/workspace-domain/features/account/agent-scopes";
import { Config, ConfigProvider, Effect, Layer, Logger, Option } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { cliSessions } from "@/db/schema";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  connectWorkspacePostgresTestDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";

const testDatabase = await connectWorkspacePostgresTestDatabase();

test.skipIf(!testDatabase)(
  "serves assistant sessions without the outer preview RPC generation header",
  async () => {
    const { db, databasePool } = requireTestDatabase(testDatabase);
    const fixtures = workspaceFixtures(db);
    const email = testEmailAddress(`assistant-gateway-${crypto.randomUUID()}`);
    const { accountId } = await Effect.runPromise(
      fixtures.account("assistant-gateway", { email, roles: ["administrator"] })
    );
    const sessionId = CliSessionId.make(crypto.randomUUID());
    await Effect.runPromise(
      db.insert(cliSessions).values({
        id: sessionId,
        approvedByAccountId: accountId,
        approvedByAccountEmail: email,
        tokenHash: Buffer.from(
          crypto.getRandomValues(new Uint8Array(32))
        ).toString("base64url"),
        clientName: "Fixture CLI",
        cliVersion: "1.0.0",
        buildTarget: "development",
      })
    );

    const origin = "https://workspace.example.test";
    const resource = `${origin}/api/mcp`;
    const clientId = "https://client.example.test/metadata.json";
    const accessToken = "synthetic-administration-token";
    const shared = Layer.merge(
      Layer.succeed(WorkspaceDatabase, WorkspaceDatabase.make(db)),
      WorkspaceDatabaseAdvisoryLock.makeLayer(databasePool)
    );
    const sessionProviderSettings: { checkout: boolean; calendar: boolean }[] =
      [];
    let clientLookupAvailable = true;
    const authenticationErrors: unknown[] = [];
    const unavailableResponses: unknown[] = [];
    const toolRejections: unknown[] = [];
    const clients = Layer.effect(
      CustomerAgentClientDirectory,
      Effect.map(CustomerAgentClientDirectory, (directory) => ({
        find: (id) =>
          directory.find(id).pipe(
            Effect.tap(() =>
              Effect.gen(function* () {
                const checkout = yield* Config.option(
                  Config.String("CHECKOUT_PAY_STATE_KEYS")
                );
                const calendar = yield* Config.option(
                  Config.String("GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID")
                );
                sessionProviderSettings.push({
                  checkout: Option.isSome(checkout),
                  calendar: Option.isSome(calendar),
                });
              }).pipe(Effect.orDie)
            )
          ),
      }))
    ).pipe(
      Layer.provide(
        CustomerAgentClientDirectory.fromAuthority({
          findPublicClient: async () => {
            if (!clientLookupAvailable) {
              throw new Error("Synthetic client lookup outage");
            }
            return { client_id: clientId, client_name: "Synthetic Assistant" };
          },
        })
      )
    );
    const gateway = AgentToolsGatewayContainer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ReviewAccounts.Default,
          StandaloneBackendHost,
          Layer.succeed(AgentToolViewDocuments, new Map()),
          Layer.succeed(ContainerAuthGateway, {
            publicOrigin: origin,
            handler: async () => new Response(null, { status: 404 }),
            isTrustedOrigin: async () => false,
          }),
          Layer.succeed(CustomerAgentTokenAuthority, {
            resource,
            validateAccessToken: async (token) =>
              token === accessToken
                ? {
                    active: true,
                    sub: accountId,
                    client_id: clientId,
                    scope: administrationAgentScope,
                    aud: resource,
                  }
                : null,
            findUser: async () => ({
              id: accountId,
              email,
              emailVerified: true,
              name: "Synthetic Administrator",
              createdAt: new Date(0),
              updatedAt: new Date(0),
            }),
          }),
          clients
        ).pipe(Layer.provideMerge(shared))
      )
    );

    const toolCall = (name: string) =>
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: {} },
        }),
      });
    const configuration = {
      ...process.env,
      WORKSPACE_DEPLOYMENT_STAGE: "development",
      WORKSPACE_PUBLIC_ORIGIN: origin,
    };
    // The preview RPC route provides route middleware while building its gateway.
    const previewGeneration = HttpRouter.middleware((httpEffect) =>
      Effect.flatMap(HttpServerRequest.HttpServerRequest, ({ headers }) =>
        headers["x-deskohub-preview-generation"] === "synthetic-generation"
          ? httpEffect
          : Effect.succeed(HttpServerResponse.empty({ status: 503 }))
      )
    ).layer;
    const spans = recordServerSpans();
    const handlerFor = async (env: Record<string, string | undefined>) => {
      const handler = await Effect.runPromise(
        AgentToolsGateway.pipe(
          Effect.provide(gateway.pipe(Layer.provide(previewGeneration))),
          Effect.provide(spans.layer),
          Effect.provide(
            Logger.layer([
              Logger.make(({ message }) => {
                if (!Array.isArray(message)) return;
                if (
                  message[0] ===
                  "Assistant administration authentication failed"
                ) {
                  authenticationErrors.push(message[1]);
                }
                if (
                  message[0] === "Assistant administration service unavailable"
                ) {
                  unavailableResponses.push(message[1]);
                }
                if (message[0] === "Agent tool call was rejected") {
                  toolRejections.push(message[1]);
                }
              }),
            ])
          ),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnvRecord(env)
          )
        )
      );
      if (handler === null) throw new Error("expected an MCP handler");
      return handler;
    };

    const adminHandler = await handlerFor({
      ...configuration,
      CHECKOUT_PAY_STATE_KEYS: undefined,
      GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID: undefined,
    });
    const expectSessions = async () => {
      const sessions = await adminHandler(toolCall("admin_list_sessions"));
      expect(sessions.status).toBe(200);
      const sessionsBody = await sessions.text();
      expect(sessionsBody).toContain('"structuredContent":{"items":[{');
      expect(sessionsBody).toContain(`"id":"${sessionId}"`);
      expect(sessionsBody).toContain('"clientName":"Fixture CLI"');
    };

    await expectSessions();
    expect(spans.requests).toEqual(["GET"]);

    clientLookupAvailable = false;
    const unavailable = await adminHandler(toolCall("admin_list_sessions"));
    expect(await unavailable.text()).toContain('"isError":true');
    expect(authenticationErrors).toEqual([
      { error: "AssistantClientLookupUnavailable" },
    ]);
    expect(unavailableResponses).toEqual([
      { status: 503, error: "CliServiceUnavailable" },
    ]);

    expect(toolRejections).toEqual([{ code: "administration_failed" }]);
    clientLookupAvailable = true;
    await expectSessions();

    expect(sessionProviderSettings).toEqual([
      { checkout: false, calendar: false },
      { checkout: false, calendar: false },
    ]);

    const customerHandler = await handlerFor(configuration);
    const invalid = await customerHandler(toolCall("check_availability"));
    expect(invalid.status).toBe(200);
    expect(await invalid.text()).toContain(
      '"structuredContent":{"error":{"code":"invalid_input"'
    );
  }
);
