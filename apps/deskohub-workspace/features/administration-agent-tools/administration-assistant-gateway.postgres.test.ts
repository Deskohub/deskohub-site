import "@/shared/testing/workspace-test-env";

import { expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { ContainerAuthGateway } from "@deskohub/workspace-backend/features/account/auth/container-auth";
import { CustomerAgentTokenAuthority } from "@deskohub/workspace-backend/features/account/backend/auth/customer-agent-authorization.service";
import { CustomerAgentClientDirectory } from "@deskohub/workspace-backend/features/account/backend/auth/customer-agent-client-directory.service";
import { AgentToolViewDocuments } from "@deskohub/workspace-backend/features/agent-tools/agent-tool-view";
import { AgentToolsGatewayContainer } from "@deskohub/workspace-backend/features/agent-tools/agent-tools-container";
import { AgentToolsGateway } from "@deskohub/workspace-backend/features/agent-tools/agent-tools-gateway";
import { ReviewAccounts } from "@deskohub/workspace-backend/features/review-accounts/backend/review-accounts.repository";
import { administrationAgentScope } from "@deskohub/workspace-domain/features/account/agent-scopes";
import { Config, ConfigProvider, Effect, Layer, Option } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  connectWorkspacePostgresTestDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";

const testDatabase = await connectWorkspacePostgresTestDatabase();

test.skipIf(!testDatabase)(
  "isolates administrator sessions from customer tools configuration and preserves customer tool errors",
  async () => {
    const { db, databasePool } = requireTestDatabase(testDatabase);
    const fixtures = workspaceFixtures(db);
    const email = testEmailAddress(`assistant-gateway-${crypto.randomUUID()}`);
    const { accountId } = await Effect.runPromise(
      fixtures.account("assistant-gateway", { email, roles: ["administrator"] })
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
          findPublicClient: async () => ({
            client_id: clientId,
            client_name: "Synthetic Assistant",
          }),
        })
      )
    );
    const gateway = AgentToolsGatewayContainer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ReviewAccounts.Default,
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
    const handlerFor = async (env: Record<string, string | undefined>) => {
      const handler = await Effect.runPromise(
        AgentToolsGateway.pipe(
          Effect.provide(gateway),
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
    const sessions = await adminHandler(toolCall("admin_list_sessions"));
    expect(sessions.status).toBe(200);
    expect(await sessions.text()).toContain('"structuredContent":{"items":[]}');

    expect(sessionProviderSettings).toEqual([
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
