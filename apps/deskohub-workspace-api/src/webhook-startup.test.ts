import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  CheckoutRpcHandlers,
  EmailWebhookRpcHandlers,
  WorkspaceBackendLive,
} from "@deskohub/workspace-backend";
import { ConfigProvider, Effect, Exit, Layer } from "effect";

// The proof image starts the API with a database and an auth secret, and no Dotypos or email or payment provider configuration.
const proofEnvironment = {
  DATABASE_URL: "postgresql://postgres@127.0.0.1:1/postgres?sslmode=disable",
  DATABASE_URL_UNPOOLED:
    "postgresql://postgres@127.0.0.1:1/postgres?sslmode=disable",
  BETTER_AUTH_SECRETS: `1:${randomBytes(32).toString("base64url")}`,
};

test("webhook handlers start without Dotypos or email or payment provider configuration", async () => {
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      Layer.build(
        Layer.merge(CheckoutRpcHandlers, EmailWebhookRpcHandlers).pipe(
          Layer.provide(WorkspaceBackendLive)
        )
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
