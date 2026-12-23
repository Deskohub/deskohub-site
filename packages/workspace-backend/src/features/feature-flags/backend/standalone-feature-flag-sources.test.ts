import { describe, expect, test } from "bun:test";
import { ConfigProvider, Effect, Exit, Layer, Option } from "effect";
import { makeStandaloneFeatureFlagSources } from "./standalone-feature-flag-sources";
import {
  WorkspaceFeatureFlagService,
  WorkspaceFeatureFlagSourcesLoader,
} from "./workspace-feature-flag.service";

// The sources read configuration as a worker's would: a preview without
// PostHog management settings, with one override.
const standaloneFeatureFlagSources = makeStandaloneFeatureFlagSources(
  ConfigProvider.layer(
    ConfigProvider.fromEnv({
      env: {
        POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({
          discount_codes: true,
        }),
        VERCEL_ENV: "preview",
      },
    })
  )
);
const StandaloneFeatureFlagSourcesLayer = Layer.succeed(
  WorkspaceFeatureFlagSourcesLoader,
  () => Promise.resolve(standaloneFeatureFlagSources)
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
