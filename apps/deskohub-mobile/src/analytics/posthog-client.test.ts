import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import AsyncStorage from "@react-native-async-storage/async-storage";
import type { AnalyticsConsentStatus } from "../consent/analytics-consent";
import { postHogConstructions } from "../testing/posthog-stand-in";
import { createAnalytics } from "./analytics";
import type {
  AnalyticsClient,
  CreateAnalyticsClient,
} from "./analytics-client";

const sdkClients: string[] = [];
const createSdkClient: CreateAnalyticsClient = (): AnalyticsClient => {
  sdkClients.push("built");
  return {
    ready: () => Promise.resolve(),
    identifiedAs: () => null,
    capture: (event) => void sdkClients.push(event),
    screen: () => {},
    identify: () => {},
    setPersonProperties: () => {},
    reset: () => {},
    reloadFeatureFlags: () => Promise.resolve(),
    getFeatureFlag: () => undefined,
    holdNetwork: () => {},
    onFeatureFlags: () => () => {},
    shutDown: async () => void sdkClients.push("shut down"),
  };
};

let downloaded = Promise.withResolvers<void>();
mock.module("../platform/load-chunk", () => ({
  loadChunk: () =>
    downloaded.promise.then(() => ({
      createPostHogSdkClient: createSdkClient,
    })),
}));
const { clearPostHogStoredState, createPostHogClient } = await import(
  "./posthog-client"
);

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const storedKey = ".posthog-rn.json";

const connect = () => {
  let status: AnalyticsConsentStatus = "granted";
  const listeners = new Set<() => void>();
  const warnings: string[] = [];
  const controller = createAnalytics();
  controller.connect({
    settings: {
      apiKey: "phc_test",
      host: "https://t.example.test",
      environment: "production",
    },
    createClient: createPostHogClient,
    detectOtherSdk: () => false,
    consent: {
      status: () => status,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    clearStoredState: clearPostHogStoredState,
    warn: (message) => warnings.push(message),
  });
  controller.setIdentity({ kind: "anonymous" });
  return {
    controller,
    warnings,
    setConsent: (next: AnalyticsConsentStatus) => {
      status = next;
      for (const listener of listeners) listener();
    },
  };
};

beforeEach(async () => {
  downloaded = Promise.withResolvers<void>();
  sdkClients.length = 0;
  postHogConstructions.length = 0;
  await AsyncStorage.setItem(storedKey, "an earlier client's state");
});
afterEach(() => AsyncStorage.multiRemove([storedKey]));

test("events recorded while the SDK downloads are sent once it is ready", async () => {
  const { controller } = connect();
  controller.capture({ name: "booking started" });
  await settle();
  expect(sdkClients).toEqual([]);

  downloaded.resolve();
  await settle();
  expect(sdkClients).toEqual(["built", "booking started"]);
});

test("a withdrawal while the SDK downloads builds no client and clears the stored state", async () => {
  const { controller, setConsent } = connect();
  controller.capture({ name: "booking started" });
  setConsent("denied");
  await settle();
  expect(await AsyncStorage.getItem(storedKey)).toBeNull();

  downloaded.resolve();
  await settle();
  expect(sdkClients).toEqual([]);
});

test("a grant after such a withdrawal builds one client, without the withdrawn events", async () => {
  const { controller, setConsent } = connect();
  controller.capture({ name: "booking started" });
  setConsent("denied");
  setConsent("granted");
  await settle();
  controller.capture({ name: "sign-in started" });
  downloaded.resolve();
  await settle();
  expect(sdkClients).toEqual(["built", "sign-in started"]);

  setConsent("denied");
  await settle();
  expect(sdkClients.at(-1)).toBe("shut down");
});

test("an SDK that can't be downloaded leaves analytics off with a warning", async () => {
  const { controller, warnings } = connect();
  downloaded.reject(new Error("offline"));
  await settle();
  controller.capture({ name: "booking started" });
  await settle();
  expect(sdkClients).toEqual([]);
  expect(warnings).toHaveLength(1);
});

test("the module imports the SDK only on demand", async () => {
  const source = await Bun.file(
    new URL("./posthog-client.ts", import.meta.url)
  ).text();
  const eager = new Bun.Transpiler({ loader: "ts" })
    .scanImports(source)
    .filter(({ kind }) => kind !== "dynamic-import")
    .map(({ path }) => path);
  expect(eager).not.toContain("posthog-react-native");
  expect(eager).not.toContain("./posthog-sdk-client");
});
