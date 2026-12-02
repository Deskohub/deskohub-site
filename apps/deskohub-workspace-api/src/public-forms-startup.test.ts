import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  ContactRpcHandlers,
  ReservationInvoiceRpcHandlers,
  WorkspaceBackendLive,
} from "@deskohub/workspace-backend";
import { ConfigProvider, Effect, Exit, Layer } from "effect";

// The proof image starts the API with a database and an auth secret, and no Dotypos or email configuration.
const proofEnvironment = {
  DATABASE_URL: "postgresql://postgres@127.0.0.1:1/postgres?sslmode=disable",
  DATABASE_URL_UNPOOLED:
    "postgresql://postgres@127.0.0.1:1/postgres?sslmode=disable",
  BETTER_AUTH_SECRETS: `1:${randomBytes(32).toString("base64url")}`,
};

test("contact and post-order invoice handlers start without Dotypos or email configuration", async () => {
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      Layer.build(
        Layer.merge(ContactRpcHandlers, ReservationInvoiceRpcHandlers).pipe(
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
