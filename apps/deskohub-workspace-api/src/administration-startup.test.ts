import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  AdminCampaignsRpcHandlers,
  AdminCustomersRpcHandlers,
  AdminDiscountsRpcHandlers,
  AdminEmailsRpcHandlers,
  AdminPassesRpcHandlers,
  AdminPaymentsRpcHandlers,
  AdminReservationsRpcHandlers,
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

const buildsWithoutDotypos = <A, E>(
  handlers: Layer.Layer<A, E, Layer.Success<typeof WorkspaceBackendLive>>
) =>
  Effect.runPromiseExit(
    Effect.scoped(
      Layer.build(handlers.pipe(Layer.provide(WorkspaceBackendLive)))
    ).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown(proofEnvironment)
      )
    )
  );

test("customer administration starts without Dotypos configuration", async () => {
  const exit = await buildsWithoutDotypos(AdminCustomersRpcHandlers);
  expect(Exit.isSuccess(exit)).toBe(true);
});

test("pass administration starts without Dotypos configuration", async () => {
  const exit = await buildsWithoutDotypos(AdminPassesRpcHandlers);
  expect(Exit.isSuccess(exit)).toBe(true);
});

test("discount administration starts without Dotypos configuration", async () => {
  const exit = await buildsWithoutDotypos(AdminDiscountsRpcHandlers);
  expect(Exit.isSuccess(exit)).toBe(true);
});

test("payment administration starts without Dotypos configuration", async () => {
  const exit = await buildsWithoutDotypos(AdminPaymentsRpcHandlers);
  expect(Exit.isSuccess(exit)).toBe(true);
});

test("reservation administration, writes included, starts without Dotypos, PostHog or provider configuration", async () => {
  const exit = await buildsWithoutDotypos(AdminReservationsRpcHandlers);
  expect(Exit.isSuccess(exit)).toBe(true);
});

test("email administration starts without Cloudinary or email configuration", async () => {
  const exit = await buildsWithoutDotypos(AdminEmailsRpcHandlers);
  expect(Exit.isSuccess(exit)).toBe(true);
});

test("campaign administration starts without Dotypos or email configuration", async () => {
  const exit = await buildsWithoutDotypos(AdminCampaignsRpcHandlers);
  expect(Exit.isSuccess(exit)).toBe(true);
});
