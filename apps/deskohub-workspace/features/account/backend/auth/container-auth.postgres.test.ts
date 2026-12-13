import "@/shared/testing/workspace-test-env";
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { WorkspaceBackendLive } from "@deskohub/workspace-backend";
import { ContainerAuthGateway } from "@deskohub/workspace-backend/features/account/auth/container-auth";
import { ConfigProvider, Effect, Exit } from "effect";

import {
  connectWorkspacePostgresTestDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";

const database = await connectWorkspacePostgresTestDatabase();
const localOrigin = "http://localhost:3000";

const session = (stage: string, origin: string) =>
  Effect.gen(function* () {
    const gateway = yield* ContainerAuthGateway;
    if (!gateway) return 503;
    const response = yield* Effect.promise(() =>
      gateway.handler(
        new Request(`${origin}/api/auth/get-session`, {
          headers: { host: new URL(origin).host },
        })
      )
    );
    return response.status;
  }).pipe(
    Effect.provide(WorkspaceBackendLive),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnvRecord({
        DATABASE_URL:
          requireTestDatabase(database).pool.options.connectionString,
        BETTER_AUTH_SECRETS: `1:${randomBytes(32).toString("base64url")}`,
        WORKSPACE_DEPLOYMENT_STAGE: stage,
        WORKSPACE_PUBLIC_ORIGIN: origin,
      })
    ),
    Effect.runPromiseExit
  );

test.skipIf(!database)(
  "the development auth gateway serves anonymous session reads",
  async () => {
    const result = await session("development", localOrigin);
    expect(Exit.isSuccess(result) && result.value).toBe(200);
  }
);

test.skipIf(!database).each([
  ["development", "http://localhost:3001"],
  ["development", "https://external.example"],
  ["preview", localOrigin],
  ["production", localOrigin],
])("rejects a mismatched %s auth origin %s", async (stage, origin) => {
  expect(Exit.isFailure(await session(stage, origin))).toBe(true);
});
