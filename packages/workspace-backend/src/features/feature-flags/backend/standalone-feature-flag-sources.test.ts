import { afterAll, describe, expect, test } from "bun:test";
import { ConfigProvider, Effect, Exit, Layer, Option } from "effect";

// The sources read the process's configuration, as a worker's would: a
// preview without PostHog management settings, with one override.
const configured = {
  NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN: undefined,
  POSTHOG_API_HOST: undefined,
  POSTHOG_API_KEY: undefined,
  POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({ discount_codes: true }),
  POSTHOG_PROJECT_ID: undefined,
  VERCEL_ENV: "preview",
  WORKSPACE_DEPLOYMENT_STAGE: undefined,
};
const previous = Object.fromEntries(
  Object.keys(configured).map((name) => [name, process.env[name]])
);
const assign = (values: Readonly<Record<string, string | undefined>>) => {
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
};
// Effect snapshots process.env into the default ConfigProvider on first
// use, so a test file that ran earlier in this process would hide these
// values; drop that snapshot whenever the environment changes here.
const resetEnvironmentSnapshot = () => {
  Reflect.deleteProperty(
    ConfigProvider.ConfigProvider,
    "~effect/Context/defaultValue"
  );
};
assign(configured);
resetEnvironmentSnapshot();
afterAll(() => {
  assign(previous);
  resetEnvironmentSnapshot();
});

const { standaloneFeatureFlagSources, StandaloneFeatureFlagSourcesLayer } =
  await import("./standalone-feature-flag-sources");
const { WorkspaceFeatureFlagService } = await import(
  "./workspace-feature-flag.service"
);

describe("standalone feature flag sources", () => {
  test("classify overrides as constant and other flags per request", async () => {
    expect(
      await standaloneFeatureFlagSources.constancy("discount_codes")
    ).toEqual({ kind: "constant", value: true });
    expect(await standaloneFeatureFlagSources.constancy("office_page")).toEqual(
      {
        kind: "per-request",
      }
    );
    expect(
      await standaloneFeatureFlagSources.globalValues(["discount_codes"])
    ).toEqual({ discount_codes: true });
  });

  test("read a live constant from overrides, and none outside production", async () => {
    const read = (key: "discount_codes" | "office_page") =>
      Effect.runPromise(standaloneFeatureFlagSources.liveConstantValue(key));
    expect(await read("discount_codes")).toEqual(Option.some(true));
    expect(await read("office_page")).toEqual(Option.none());
  });

  test("serve the flag service without Next.js", async () => {
    const exit = await Effect.flatMap(WorkspaceFeatureFlagService, (flags) =>
      flags.isEnabled("discount_codes")
    ).pipe(
      Effect.provide(
        WorkspaceFeatureFlagService.Default.pipe(
          Layer.provide(StandaloneFeatureFlagSourcesLayer)
        )
      ),
      Effect.runPromiseExit
    );
    expect(exit).toEqual(Exit.succeed(true));
  });
});
