import { expect, test } from "bun:test";
import { Config, ConfigProvider, Effect } from "effect";
import { inheritedConfiguration } from "./inherited-configuration";

test("work run later reads the configuration it was built with", async () => {
  const configuration = await Effect.runPromise(
    inheritedConfiguration.pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ SYNTHETIC_SETTING: "from the service" })
      )
    )
  );
  expect(
    await Effect.runPromise(
      Config.String("SYNTHETIC_SETTING").pipe(Effect.provide(configuration))
    )
  ).toBe("from the service");
});
