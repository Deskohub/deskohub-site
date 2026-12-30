import AsyncStorage from "@react-native-async-storage/async-storage";
import { loadChunk } from "../platform/load-chunk";
import type {
  AnalyticsClient,
  CreateAnalyticsClient,
} from "./analytics-client";

/**
 * The AsyncStorage keys posthog-react-native 4.87.0 keeps all its state in
 * with `persistence: "file"` (`EVENTS_STORAGE_FILE` and `LOGS_STORAGE_FILE`
 * in its `storage.ts`): identity, super properties, flags and queued events.
 * Recheck them when upgrading the SDK.
 */
const postHogStorageKeys = [".posthog-rn.json", ".posthog-rn-logs.json"];

/**
 * Removes what earlier PostHog clients stored, so a withdrawn identity or
 * queued event can't come back with the next client. Only while no client
 * runs: a live client would write its copy back. It needs no SDK, so a
 * refusal never loads one.
 */
export const clearPostHogStoredState = (): Promise<void> =>
  AsyncStorage.multiRemove(postHogStorageKeys);

/** Retries of a failed SDK download, about 15 seconds in all. */
const sdkRetries = 5;

/**
 * Loads the PostHog SDK and builds its client. Only the analytics controller
 * calls this, after consent is granted, so a launch without consent neither
 * downloads nor evaluates the SDK. As the controller does, use nothing but
 * `shutDown` before `ready` resolves.
 */
export const createPostHogClient: CreateAnalyticsClient = (options) => {
  let sdkClient: AnalyticsClient | undefined;
  let retired = false;

  const ready = loadChunk(() => import("./posthog-sdk-client"), {
    retries: sdkRetries,
    wanted: () => !retired,
  }).then(({ createPostHogSdkClient }) => {
    // Withdrawn while the SDK loaded: constructing it would send requests.
    if (retired) return;
    sdkClient = createPostHogSdkClient(options);
    return sdkClient.ready();
  });
  // The caller of `ready` handles a failure.
  ready.catch(() => undefined);

  const loaded = (): AnalyticsClient => {
    if (sdkClient === undefined) {
      throw new Error("The PostHog client was used before it was ready.");
    }
    return sdkClient;
  };

  return {
    ready: () => ready,
    identifiedAs: () => loaded().identifiedAs(),
    capture: (event, properties) => loaded().capture(event, properties),
    screen: (name) => loaded().screen(name),
    identify: (distinctId) => loaded().identify(distinctId),
    setPersonProperties: (properties) =>
      loaded().setPersonProperties(properties),
    reset: () => loaded().reset(),
    reloadFeatureFlags: () => loaded().reloadFeatureFlags(),
    getFeatureFlag: (flag) => loaded().getFeatureFlag(flag),
    holdNetwork: (held) => loaded().holdNetwork(held),
    onFeatureFlags: (listener) => loaded().onFeatureFlags(listener),
    shutDown: () => {
      retired = true;
      // Without a client, only an earlier one's stored state is left.
      return sdkClient?.shutDown() ?? clearPostHogStoredState();
    },
  };
};
