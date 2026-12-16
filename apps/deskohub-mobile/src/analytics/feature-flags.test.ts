import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { clientRoot } from "../testing/client-root";
import { createAnalytics } from "./analytics";
import { createFeatureFlags, resolveFeatureFlagEnabled } from "./feature-flags";
import {
  type FakeAnalyticsClient,
  makeFakeAnalyticsClient,
} from "./testing/fake-analytics-client";

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const { render } = clientRoot();

const setupHook = ({
  environment = "production",
  clientFeatureFlags,
}: {
  readonly environment?: "production" | "preview" | "development";
  readonly clientFeatureFlags?: readonly string[];
} = {}) => {
  const controller = createAnalytics(
    clientFeatureFlags === undefined ? undefined : { clientFeatureFlags }
  );
  const { useFeatureFlagEnabled } = createFeatureFlags(controller);
  const clients: FakeAnalyticsClient[] = [];
  const warnings: string[] = [];
  let status: "granted" | "denied" = "granted";
  const listeners = new Set<() => void>();
  const disconnect = controller.connect({
    settings: {
      apiKey: "phc_test",
      host: "https://t.example.test",
      environment,
    },
    createClient: (options) => {
      const fake = makeFakeAnalyticsClient(options);
      clients.push(fake);
      return fake.client;
    },
    detectOtherSdk: () => false,
    consent: {
      status: () => status,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    clearStoredState: async () => {},
    warn: (message) => warnings.push(message),
  });
  return {
    controller,
    useFeatureFlagEnabled,
    clients,
    warnings,
    disconnect,
    setConsent: (next: "granted" | "denied") => {
      status = next;
      for (const listener of listeners) listener();
    },
  };
};

describe("resolveFeatureFlagEnabled", () => {
  test("gives the fallback while there is no value", () => {
    expect(resolveFeatureFlagEnabled(undefined, true)).toBe(true);
    expect(resolveFeatureFlagEnabled(undefined, false)).toBe(false);
  });

  test("uses a loaded boolean over the fallback", () => {
    expect(resolveFeatureFlagEnabled(false, true)).toBe(false);
    expect(resolveFeatureFlagEnabled(true, false)).toBe(true);
  });

  test("treats a variant as on", () => {
    expect(resolveFeatureFlagEnabled("test", false)).toBe(true);
  });
});

describe("useFeatureFlagEnabled", () => {
  test("stays on fallback with zero remote flag requests and warns once for an unregistered flag", async () => {
    const app = setupHook({ environment: "production" });
    app.controller.setIdentity({ kind: "anonymous" });
    await settle();

    let latest: boolean | undefined;
    const Probe = () => {
      latest = app.useFeatureFlagEnabled("seating_map", false);
      return null;
    };

    await render(createElement(Probe));
    expect(latest).toBe(false);
    expect(app.clients[0]?.options.remoteFeatureFlags).toBe(false);
    expect(app.clients[0]?.calls).toEqual([]);
    expect(app.warnings).toHaveLength(1);
    expect(app.warnings[0]).not.toContain("seating_map");

    await render(null);
    app.disconnect();
  });

  test("updates reactively when an explicitly registered flag loads in production and reverts on withdrawal", async () => {
    const app = setupHook({
      environment: "production",
      clientFeatureFlags: ["seating_map"],
    });
    app.controller.setIdentity({ kind: "anonymous" });
    await settle();

    let latest: boolean | undefined;
    const Probe = () => {
      latest = app.useFeatureFlagEnabled("seating_map", false);
      return null;
    };

    await render(createElement(Probe));
    expect(latest).toBe(false);
    expect(app.clients[0]?.options.remoteFeatureFlags).toBe(true);
    expect(app.clients[0]?.calls).toEqual([["reloadFeatureFlags"]]);

    await act(async () => {
      app.clients[0]?.finishFlagReload(0, { seating_map: true });
      await settle();
    });
    expect(latest).toBe(true);

    await act(async () => {
      app.setConsent("denied");
      await settle();
    });
    expect(latest).toBe(false);
    expect(app.warnings).toEqual([]);

    await render(null);
    app.disconnect();
  });

  test("honors development sample-data overrides without enabling remote flags or warning", async () => {
    const globals = globalThis as { __DEV__?: boolean };
    const prevDev = globals.__DEV__;
    const prevSampleData = process.env.EXPO_PUBLIC_ACCOUNT_SAMPLE_DATA;
    const prevSampleFlags = process.env.EXPO_PUBLIC_ACCOUNT_SAMPLE_FLAGS;
    try {
      globals.__DEV__ = true;
      process.env.EXPO_PUBLIC_ACCOUNT_SAMPLE_DATA = "1";
      process.env.EXPO_PUBLIC_ACCOUNT_SAMPLE_FLAGS = "seating_map";

      const app = setupHook({ environment: "development" });
      app.controller.setIdentity({ kind: "anonymous" });
      await settle();

      let latest: boolean | undefined;
      const Probe = () => {
        latest = app.useFeatureFlagEnabled("seating_map", false);
        return null;
      };

      await render(createElement(Probe));
      expect(latest).toBe(true);
      expect(app.clients[0]?.options.remoteFeatureFlags).toBe(false);
      expect(app.clients[0]?.calls).toEqual([]);
      expect(app.warnings).toEqual([]);

      await render(null);
      app.disconnect();
    } finally {
      globals.__DEV__ = prevDev;
      if (prevSampleData === undefined) {
        delete process.env.EXPO_PUBLIC_ACCOUNT_SAMPLE_DATA;
      } else {
        process.env.EXPO_PUBLIC_ACCOUNT_SAMPLE_DATA = prevSampleData;
      }
      if (prevSampleFlags === undefined) {
        delete process.env.EXPO_PUBLIC_ACCOUNT_SAMPLE_FLAGS;
      } else {
        process.env.EXPO_PUBLIC_ACCOUNT_SAMPLE_FLAGS = prevSampleFlags;
      }
    }
  });
});
