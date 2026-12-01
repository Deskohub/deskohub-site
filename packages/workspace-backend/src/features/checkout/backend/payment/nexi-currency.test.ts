import { expect, test } from "bun:test";
import { ConfigProvider, Effect, Exit } from "effect";
import { nexiCurrencyOverride } from "./nexi-currency";

const sandboxEnvironment = {
  NEXI_API_KEY: "api-key",
  NEXI_API_ORIGIN: "https://xpaysandbox.nexigroup.com",
  NEXI_CHECKOUT_CURRENCY_OVERRIDE: "EUR",
  VERCEL_ENV: "preview",
};

const readOverride = (env: Record<string, string>) =>
  Effect.runPromiseExit(
    nexiCurrencyOverride.pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnv({ env })
      )
    )
  );

const overrideOf = async (env: Record<string, string>) => {
  const exit = await readOverride(env);
  return Exit.isSuccess(exit) ? exit.value : "failed";
};

test("the sandbox outside production charges the override currency", async () => {
  expect(await overrideOf(sandboxEnvironment)).toBe("EUR");
});

test("production ignores the override", async () => {
  expect(
    await overrideOf({ ...sandboxEnvironment, VERCEL_ENV: "production" })
  ).toBeUndefined();
});

test("a non-sandbox Nexi origin ignores the override", async () => {
  expect(
    await overrideOf({
      ...sandboxEnvironment,
      NEXI_API_ORIGIN: "https://nexi.test.invalid",
    })
  ).toBeUndefined();
});

test("an empty override counts as unset", async () => {
  expect(
    await overrideOf({
      ...sandboxEnvironment,
      NEXI_CHECKOUT_CURRENCY_OVERRIDE: "",
    })
  ).toBeUndefined();
});

test("only EUR is a valid override", async () => {
  expect(
    Exit.isFailure(
      await readOverride({
        ...sandboxEnvironment,
        NEXI_CHECKOUT_CURRENCY_OVERRIDE: "CZK",
      })
    )
  ).toBe(true);
});
