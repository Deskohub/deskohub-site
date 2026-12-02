import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  AnalyticsWarehouseRpcHandlers,
  WorkspaceBackendLive,
} from "@deskohub/workspace-backend";
import { ConfigProvider, Effect, Exit, Layer } from "effect";

// The proof image starts the API with a database and an auth secret, and no
// Dotypos configuration or analytics warehouse source token.
const proofEnvironment = {
  DATABASE_URL: "postgresql://postgres@127.0.0.1:1/postgres?sslmode=disable",
  DATABASE_URL_UNPOOLED:
    "postgresql://postgres@127.0.0.1:1/postgres?sslmode=disable",
  BETTER_AUTH_SECRETS: `1:${randomBytes(32).toString("base64url")}`,
};

test("the analytics warehouse source starts without Dotypos configuration or its token", async () => {
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      Layer.build(
        AnalyticsWarehouseRpcHandlers.pipe(Layer.provide(WorkspaceBackendLive))
      )
    ).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown(proofEnvironment)
      )
    )
  );

  expect(Exit.isSuccess(exit)).toBe(true);
});
