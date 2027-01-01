import { describe, expect, test } from "bun:test";
import { postHogConstructions } from "../testing/posthog-stand-in";
import { createAnalytics } from "./analytics";
import type { DeploymentEnvironment } from "./analytics-settings";
import { createPostHogSdkClient } from "./posthog-sdk-client";

const connectProductionClient = ({
  environment = "production",
  clientFeatureFlags,
}: {
  readonly environment?: DeploymentEnvironment;
  readonly clientFeatureFlags?: readonly string[];
} = {}) => {
  postHogConstructions.length = 0;
  const controller = createAnalytics(
    clientFeatureFlags === undefined ? undefined : { clientFeatureFlags }
  );
  // Preloaded PostHogStandIn omits ready()/shutdown(); this verifies constructor
  // config synchronously before ready() is awaited.
  controller.connect({
    settings: {
      apiKey: "phc_test",
      host: "https://t.example.test",
      environment,
    },
    createClient: (options) => {
      createPostHogSdkClient(options);
      return {
        ready: () => new Promise<void>(() => {}),
        identifiedAs: () => null,
        capture: () => {},
        screen: () => {},
        identify: () => {},
        setPersonProperties: () => {},
        reset: () => {},
        reloadFeatureFlags: () => Promise.resolve(),
        getFeatureFlag: () => undefined,
        holdNetwork: () => {},
        onFeatureFlags: () => () => {},
        shutDown: () => Promise.resolve(),
      };
    },
    detectOtherSdk: () => false,
    consent: {
      status: () => "granted",
      subscribe: () => () => {},
    },
    clearStoredState: () => Promise.resolve(),
    warn: () => {},
  });
  controller.setIdentity({ kind: "anonymous" });
  return postHogConstructions[0];
};

describe("createPostHogSdkClient", () => {
  test.each([
    [true, false],
    [false, true],
  ])(
    "with remote flags %p, sets disableRemoteFeatureFlags to %p and preloadFeatureFlags to false",
    (remoteFeatureFlags, disabled) => {
      postHogConstructions.length = 0;
      createPostHogSdkClient({
        apiKey: "phc_test",
        host: "https://t.example.test",
        remoteFeatureFlags,
        superProperties: {},
      });
      expect(postHogConstructions[0]?.options.disableRemoteFeatureFlags).toBe(
        disabled
      );
      expect(postHogConstructions[0]?.options.preloadFeatureFlags).toBe(false);
    }
  );

  test("disables remote feature flags by default in production when no client flags are registered", () => {
    const construction = connectProductionClient({ environment: "production" });
    expect(construction?.options.disableRemoteFeatureFlags).toBe(true);
    expect(construction?.options.preloadFeatureFlags).toBe(false);
  });

  test("enables remote feature flags in production only with explicit client-flag opt-in", () => {
    const construction = connectProductionClient({
      environment: "production",
      clientFeatureFlags: ["seating_map"],
    });
    expect(construction?.options.disableRemoteFeatureFlags).toBe(false);
    expect(construction?.options.preloadFeatureFlags).toBe(false);
  });

  test.each(["preview", "development"] as const)(
    "keeps remote feature flags disabled in %s even with explicit client-flag opt-in",
    (environment) => {
      const construction = connectProductionClient({
        environment,
        clientFeatureFlags: ["seating_map"],
      });
      expect(construction?.options.disableRemoteFeatureFlags).toBe(true);
      expect(construction?.options.preloadFeatureFlags).toBe(false);
    }
  );
});
