import { expect, test } from "bun:test";
import { NexiService } from "@deskohub/nexi";
import { ConfigProvider, Effect, Exit } from "effect";
import { WorkspaceNexiLayer } from "./nexi.config";

const nexiEnvironment = {
  NEXI_API_KEY: "api-key",
  NEXI_API_ORIGIN: "https://nexi.test.invalid",
  VERCEL_ENV: "preview",
};

const buildNexi = (env: Record<string, string>) =>
  Effect.runPromiseExit(
    Effect.service(NexiService).pipe(
      Effect.provide(WorkspaceNexiLayer),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnv({ env })
      )
    )
  );

test("the Nexi client builds from the configured connection", async () => {
  expect(Exit.isSuccess(await buildNexi(nexiEnvironment))).toBe(true);
});

test("the Nexi client needs an API key and a URL origin", async () => {
  const { NEXI_API_KEY: _, ...withoutKey } = nexiEnvironment;

  expect(Exit.isFailure(await buildNexi(withoutKey))).toBe(true);
  expect(
    Exit.isFailure(
      await buildNexi({ ...nexiEnvironment, NEXI_API_ORIGIN: "not a URL" })
    )
  ).toBe(true);
});
