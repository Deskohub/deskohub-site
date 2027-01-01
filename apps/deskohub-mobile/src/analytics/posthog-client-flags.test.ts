import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { dirname, join } from "node:path";
import type { AnalyticsConsentStatus } from "../consent/analytics-consent";
import { createAnalytics } from "./analytics";
import type { DeploymentEnvironment } from "./analytics-settings";

// Load the installed SDK without its React component exports, which require
// native modules. Keep its real storage, identify/reset and reload behavior.
const sdk: typeof import("posthog-react-native") = await import(
  join(
    dirname(Bun.resolveSync("posthog-react-native", import.meta.dir)),
    "posthog-rn.js"
  )
);
mock.module("posthog-react-native", () => ({
  default: sdk.PostHog,
  PostHogPersistedProperty: sdk.PostHogPersistedProperty,
}));

const paths: string[] = [];
const requests = spyOn(sdk.PostHog.prototype, "fetch").mockImplementation(
  async (url) => {
    const path = new URL(url).pathname;
    paths.push(path);
    return Response.json(
      path.startsWith("/flags")
        ? {
            requestId: "test-request",
            flags: {
              seating_map: { key: "seating_map", enabled: true, metadata: {} },
            },
            featureFlags: { seating_map: true },
          }
        : { status: 1 }
    );
  }
);
const flagCalls = () => paths.filter((path) => path.startsWith("/flags"));
const identifies = spyOn(sdk.PostHog.prototype, "identify");
const resets = spyOn(sdk.PostHog.prototype, "reset");
const properties = spyOn(sdk.PostHog.prototype, "setPersonProperties");
afterEach(() => {
  paths.length = 0;
  requests.mockClear();
  identifies.mockClear();
  resets.mockClear();
  properties.mockClear();
});

const { createPostHogClient } = await import("./posthog-client");

// The client starts once its SDK module has loaded, a few tasks later.
await import("./posthog-sdk-client");
const settle = () => Bun.sleep(5);

const setup = ({
  environment = "production",
  clientFeatureFlags,
  consent = "granted",
  accountCheck = false,
}: {
  readonly environment?: DeploymentEnvironment;
  readonly clientFeatureFlags?: readonly string[];
  readonly consent?: AnalyticsConsentStatus;
  readonly accountCheck?: boolean;
} = {}) => {
  let status = consent;
  const consentListeners = new Set<() => void>();
  const checkListeners = new Set<() => void>();
  const checkedAccounts = new Set<string>();
  const warnings: string[] = [];
  const controller = createAnalytics(
    clientFeatureFlags === undefined ? undefined : { clientFeatureFlags }
  );
  const disconnect = controller.connect({
    settings: {
      apiKey: "phc_test",
      host: "https://t.example.test",
      environment,
    },
    createClient: createPostHogClient,
    detectOtherSdk: () => false,
    consent: {
      status: () => status,
      subscribe: (listener) => {
        consentListeners.add(listener);
        return () => consentListeners.delete(listener);
      },
    },
    ...(accountCheck
      ? {
          accountCheck: {
            holds: (accountId) => !checkedAccounts.has(accountId),
            subscribe: (listener) => {
              checkListeners.add(listener);
              return () => checkListeners.delete(listener);
            },
          },
        }
      : {}),
    clearStoredState: () => Promise.resolve(),
    warn: (message) => warnings.push(message),
  });
  return {
    controller,
    warnings,
    disconnect,
    setConsent: (next: AnalyticsConsentStatus) => {
      status = next;
      for (const listener of consentListeners) listener();
    },
    settleCheck: (accountId: string) => {
      checkedAccounts.add(accountId);
      for (const listener of checkListeners) listener();
    },
    recheck: () => {
      checkedAccounts.clear();
      for (const listener of checkListeners) listener();
    },
  };
};

describe("createPostHogClient flag quota behavior", () => {
  test("sends zero /flags requests across normal production startup, sign-in, person changes, switch, sign-out, hold and consent cycles", async () => {
    const app = setup({ environment: "production", accountCheck: true });

    app.controller.setIdentity({ kind: "anonymous" });
    app.controller.screen("/home");
    app.controller.capture({ name: "booking started" });
    await settle();

    // Sign in as a test account (triggers identify + setPersonProperties).
    app.controller.setIdentity({
      kind: "authenticated",
      accountId: "acc_1",
      testAccount: true,
    });
    app.settleCheck("acc_1");
    await settle();

    // Foreground recheck hold and release.
    app.recheck();
    app.settleCheck("acc_1");
    await settle();

    // Switch account (triggers reset + identify) and sign out (triggers reset).
    app.controller.setIdentity({
      kind: "authenticated",
      accountId: "acc_2",
      testAccount: false,
    });
    app.settleCheck("acc_2");
    await settle();

    app.controller.setIdentity({ kind: "anonymous" });
    await settle();

    // Withdraw and re-grant consent (shuts down first client, builds second).
    app.setConsent("denied");
    await settle();
    app.setConsent("granted");
    await settle();

    expect(flagCalls()).toEqual([]);
    expect(paths.some((path) => path.includes("/config"))).toBe(true);
    expect(identifies.mock.calls.map(([id]) => id)).toEqual([
      "workspace-account:acc_1",
      "workspace-account:acc_2",
    ]);
    expect(properties).toHaveBeenCalledWith(
      { $internal_or_test_user: true },
      undefined,
      false
    );
    expect(resets).toHaveBeenCalledTimes(2);
    expect(app.warnings).toEqual([]);

    app.disconnect();
  });

  test("treats direct reloadFeatureFlags as a no-op when remoteFeatureFlags is false", async () => {
    const client = createPostHogClient({
      apiKey: "phc_test",
      host: "https://t.example.test",
      remoteFeatureFlags: false,
      superProperties: { "deployment.environment.name": "production" },
    });
    await client.ready();
    await expect(client.reloadFeatureFlags()).resolves.toBeUndefined();
    expect(flagCalls()).toEqual([]);
    await client.shutDown();
  });

  test("loads an explicitly registered flag from the SDK in production", async () => {
    const app = setup({
      environment: "production",
      clientFeatureFlags: ["seating_map"],
    });
    app.controller.setIdentity({
      kind: "authenticated",
      accountId: "acc_1",
      testAccount: true,
    });
    await settle();
    expect(flagCalls().length).toBeGreaterThan(0);
    expect(properties).toHaveBeenCalledWith(
      { $internal_or_test_user: true },
      undefined,
      false
    );
    expect(app.warnings).toEqual([]);
    expect(app.controller.featureFlag("seating_map")).toBe(true);
    app.disconnect();
    await settle();
  });

  test("keeps /flags off in preview even with explicit client-flag opt-in", async () => {
    const app = setup({
      environment: "preview",
      clientFeatureFlags: ["seating_map"],
    });

    app.controller.setIdentity({
      kind: "authenticated",
      accountId: "acc_1",
      testAccount: false,
    });
    await settle();

    expect(flagCalls()).toEqual([]);
    expect(app.controller.featureFlag("seating_map")).toBeUndefined();
    expect(app.warnings).toEqual([]);

    app.disconnect();
  });
});
