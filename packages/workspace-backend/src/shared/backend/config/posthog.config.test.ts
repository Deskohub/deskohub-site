import { describe, expect, test } from "bun:test";
import { PostHogProjectId } from "@deskohub/analytics-posthog/identifiers";
import { ConfigProvider, Effect, Logger, Option } from "effect";
import {
  postHogManagementConnection,
  postHogRuntimeConfig,
} from "./posthog.config";

const readWith = <A>(
  effect: Effect.Effect<A>,
  config: Readonly<Record<string, string>>
) => {
  const warnings: unknown[] = [];
  const value = Effect.runSync(
    effect.pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown(config)
      ),
      Effect.provide(
        Logger.layer([
          Logger.make(({ logLevel, message }) => {
            if (logLevel === "Warn") warnings.push(message);
          }),
        ])
      )
    )
  );
  return { value, warnings };
};

describe("PostHog runtime config", () => {
  test("reads an unconfigured runtime without failing", () => {
    expect(readWith(postHogRuntimeConfig, {}).value).toEqual({
      environment: "development",
      ingestHost: "https://eu.i.posthog.com",
      serviceName: "deskohub-workspace",
      serviceNamespace: "deskohub",
    });
  });

  test("reads the project token, ingest host and deployment stage", () => {
    const { value } = readWith(postHogRuntimeConfig, {
      NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN: " phc_synthetic ",
      POSTHOG_INGEST_HOST: "https://ingest.posthog.example",
      WORKSPACE_DEPLOYMENT_STAGE: "production",
    });
    expect(value).toMatchObject({
      environment: "production",
      ingestHost: "https://ingest.posthog.example",
      projectToken: "phc_synthetic",
    });
  });

  test("narrows preview overrides to the generated contract", () => {
    const { value } = readWith(postHogRuntimeConfig, {
      VERCEL_ENV: "preview",
      POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({ discount_codes: true }),
    });
    expect(value.featureFlagOverrides).toEqual({ discount_codes: true });
  });

  test("ignores overrides in production with a warning", () => {
    const { value, warnings } = readWith(postHogRuntimeConfig, {
      VERCEL_ENV: "production",
      POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({ discount_codes: true }),
    });
    expect(value.featureFlagOverrides).toBeUndefined();
    expect(warnings).toHaveLength(1);
  });

  test("ignores malformed overrides with a warning", () => {
    const { value, warnings } = readWith(postHogRuntimeConfig, {
      VERCEL_ENV: "preview",
      POSTHOG_FEATURE_FLAG_OVERRIDES: "{not json",
    });
    expect(value.featureFlagOverrides).toBeUndefined();
    expect(warnings).toHaveLength(1);
  });
});

describe("PostHog management connection", () => {
  test("is none unless key, host and project are all set", () => {
    expect(
      readWith(postHogManagementConnection, {
        POSTHOG_API_KEY: "phx_synthetic",
        POSTHOG_API_HOST: "https://eu.posthog.com",
      }).value
    ).toEqual(Option.none());
  });

  test("reaches the configured project", () => {
    const { value } = readWith(postHogManagementConnection, {
      POSTHOG_API_KEY: "phx_synthetic",
      POSTHOG_API_HOST: "https://eu.posthog.com",
      POSTHOG_PROJECT_ID: "12345",
    });
    expect(Option.getOrUndefined(value)).toEqual({
      apiKey: "phx_synthetic",
      host: new URL("https://eu.posthog.com"),
      projectId: PostHogProjectId.make("12345"),
    });
  });
});
