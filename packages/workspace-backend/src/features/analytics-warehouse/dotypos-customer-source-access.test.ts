import { describe, expect, test } from "bun:test";
import { ConfigProvider, Effect, Exit, Option, Redacted } from "effect";
import {
  DotyposCustomerSourceAccess,
  resolveDotyposCustomerSourceToken,
} from "./dotypos-customer-source-access";

const configuredToken = "synthetic-source-token-0123456789abcdef";

describe("resolveDotyposCustomerSourceToken", () => {
  test("enables the source only on production with a configured token", () => {
    const token = resolveDotyposCustomerSourceToken({
      deploymentStage: "production",
      configuredToken,
    });

    expect(Option.map(token, Redacted.value)).toEqual(
      Option.some(configuredToken)
    );
  });

  test("keeps the source disabled without a token", () => {
    expect(
      resolveDotyposCustomerSourceToken({
        deploymentStage: "production",
        configuredToken: undefined,
      })
    ).toEqual(Option.none());
  });

  for (const deploymentStage of ["preview", "development"] as const) {
    test(`keeps the source disabled on ${deploymentStage} even with a token`, () => {
      expect(
        resolveDotyposCustomerSourceToken({ deploymentStage, configuredToken })
      ).toEqual(Option.none());
    });
  }
});

const readAccess = (env: Record<string, string | undefined>) =>
  Effect.runPromiseExit(
    Effect.service(DotyposCustomerSourceAccess).pipe(
      Effect.map(({ token }) => Option.map(token, Redacted.value)),
      Effect.provide(DotyposCustomerSourceAccess.FromConfig),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown(env)
      )
    )
  );

describe("DotyposCustomerSourceAccess.FromConfig", () => {
  test.each([
    { WORKSPACE_DEPLOYMENT_STAGE: "production" },
    { VERCEL_ENV: "production" },
  ])("reads the token on a production stage from %p", async (stage) => {
    expect(
      await readAccess({
        ...stage,
        ANALYTICS_WAREHOUSE_SOURCE_TOKEN: configuredToken,
      })
    ).toEqual(Exit.succeed(Option.some(configuredToken)));
  });

  test("prefers the Workspace deployment stage over Vercel's", async () => {
    expect(
      await readAccess({
        WORKSPACE_DEPLOYMENT_STAGE: "preview",
        VERCEL_ENV: "production",
        ANALYTICS_WAREHOUSE_SOURCE_TOKEN: configuredToken,
      })
    ).toEqual(Exit.succeed(Option.none()));
  });

  test("treats an empty token as unset", async () => {
    expect(
      await readAccess({
        WORKSPACE_DEPLOYMENT_STAGE: "production",
        ANALYTICS_WAREHOUSE_SOURCE_TOKEN: "",
      })
    ).toEqual(Exit.succeed(Option.none()));
  });

  test("refuses a token shorter than 32 characters", async () => {
    const exit = await readAccess({
      WORKSPACE_DEPLOYMENT_STAGE: "production",
      ANALYTICS_WAREHOUSE_SOURCE_TOKEN: "too-short",
    });

    expect(Exit.isFailure(exit)).toBe(true);
  });
});
