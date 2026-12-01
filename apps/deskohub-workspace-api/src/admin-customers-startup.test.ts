import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  AdminCampaignsRpcHandlers,
  AdminCustomersRpcHandlers,
  AdminEmailsRpcHandlers,
  WorkspaceBackendLive,
} from "@deskohub/workspace-backend";
import { ConfigProvider, Effect, Exit, Layer } from "effect";

// The proof image starts the API with a database and an auth secret, and no Dotypos configuration.
const proofEnvironment = {
  DATABASE_URL: "postgresql://postgres@127.0.0.1:1/postgres?sslmode=disable",
  DATABASE_URL_UNPOOLED:
    "postgresql://postgres@127.0.0.1:1/postgres?sslmode=disable",
  BETTER_AUTH_SECRETS: `1:${randomBytes(32).toString("base64url")}`,
};

test("customer administration starts without Dotypos configuration", async () => {
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      Layer.build(
        AdminCustomersRpcHandlers.pipe(Layer.provide(WorkspaceBackendLive))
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

test("email administration starts without Cloudinary or email configuration", async () => {
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      Layer.build(
        AdminEmailsRpcHandlers.pipe(Layer.provide(WorkspaceBackendLive))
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

test("campaign administration starts without Dotypos or email configuration", async () => {
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      Layer.build(
        AdminCampaignsRpcHandlers.pipe(Layer.provide(WorkspaceBackendLive))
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
