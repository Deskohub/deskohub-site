import { expect, test } from "bun:test";
import { DotyposRuntimeConfig, DotyposService } from "@deskohub/dotypos";
import { dotyposApiTimeoutDefaultMilliseconds } from "@deskohub/dotypos/api-timeout";
import { ConfigProvider, Effect, Exit } from "effect";
import {
  WorkspaceDotyposLayer,
  WorkspaceDotyposRuntimeConfigLayer,
} from "./dotypos.config";

const dotyposEnvironment = {
  DOTYPOS_API_URL: "https://dotypos.test.invalid/v2",
  DOTYPOS_BRANCH_ID: "1",
  DOTYPOS_CLIENT_ID: "client",
  DOTYPOS_CLIENT_SECRET: "client-secret",
  DOTYPOS_CLOUD_ID: "2",
  DOTYPOS_EMPLOYEE_ID: "3",
  DOTYPOS_REFRESH_TOKEN: "refresh-token",
};

const withEnvironment = (env: Record<string, string>) =>
  Effect.provideService(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromEnv({ env })
  );

const readRuntimeConfig = (env: Record<string, string>) =>
  Effect.runPromiseExit(
    Effect.service(DotyposRuntimeConfig).pipe(
      Effect.provide(WorkspaceDotyposRuntimeConfigLayer),
      withEnvironment(env)
    )
  );

test("separate requests share one process-wide Dotypos adapter and its token cache", async () => {
  const resolveDotypos = () =>
    Effect.runPromise(
      Effect.service(DotyposService).pipe(
        Effect.provide(WorkspaceDotyposLayer),
        withEnvironment(dotyposEnvironment)
      )
    );
  const first = await resolveDotypos();
  const second = await resolveDotypos();

  expect(second).toBe(first);
});

test("an empty API timeout falls back to the default", async () => {
  const exit = await readRuntimeConfig({
    ...dotyposEnvironment,
    DOTYPOS_API_TIMEOUT: "",
  });

  expect(Exit.isSuccess(exit) && exit.value.apiTimeout).toBe(
    dotyposApiTimeoutDefaultMilliseconds
  );
});

test("a configured API timeout must be a positive integer", async () => {
  expect(
    Exit.isFailure(
      await readRuntimeConfig({
        ...dotyposEnvironment,
        DOTYPOS_API_TIMEOUT: "1.5",
      })
    )
  ).toBe(true);
});

test("a missing Dotypos variable fails the configuration", async () => {
  const { DOTYPOS_REFRESH_TOKEN: _, ...withoutToken } = dotyposEnvironment;

  expect(Exit.isFailure(await readRuntimeConfig(withoutToken))).toBe(true);
});
