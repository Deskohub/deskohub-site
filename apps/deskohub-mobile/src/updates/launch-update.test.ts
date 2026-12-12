import { describe, expect, test } from "bun:test";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import type * as Updates from "expo-updates";
import {
  type LaunchUpdatePhase,
  type LaunchUpdateSource,
  launchCheckTimeoutMs,
  launchDownloadTimeoutMs,
  runLaunchUpdate,
  shouldCheckLaunchUpdate,
} from "./launch-update";
import { type ReadyUpdate, updateReloadScreenOptions } from "./ota-update";

type CheckResult = Awaited<
  ReturnType<LaunchUpdateSource["checkForUpdateAsync"]>
>;
type FetchResult = Awaited<ReturnType<LaunchUpdateSource["fetchUpdateAsync"]>>;

const available = {
  isAvailable: true,
  isRollBackToEmbedded: false,
  manifest: { id: "update-a" },
  reason: undefined,
} as unknown as CheckResult;

const unavailable = {
  isAvailable: false,
  isRollBackToEmbedded: false,
  manifest: undefined,
  reason: "noUpdateAvailableOnServer",
} as unknown as CheckResult;

const rollBack = {
  isAvailable: false,
  isRollBackToEmbedded: true,
  manifest: undefined,
  reason: undefined,
} as unknown as CheckResult;

const fetchedNew = {
  isNew: true,
  isRollBackToEmbedded: false,
  manifest: { id: "update-a" },
} as unknown as FetchResult;

const fetchedRollBack = {
  isNew: false,
  isRollBackToEmbedded: true,
  manifest: undefined,
} as unknown as FetchResult;

const fetchedNothingNew = {
  isNew: false,
  isRollBackToEmbedded: false,
  manifest: undefined,
} as unknown as FetchResult;

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const makeSource = ({
  isEmbeddedLaunch = false,
  check = async () => unavailable,
  fetch = async () => fetchedNew,
  reload = async () => undefined,
}: {
  readonly isEmbeddedLaunch?: boolean;
  readonly check?: () => Promise<CheckResult>;
  readonly fetch?: () => Promise<FetchResult>;
  readonly reload?: (
    options?: Parameters<LaunchUpdateSource["reloadAsync"]>[0]
  ) => Promise<void>;
}) => {
  const calls = {
    check: 0,
    fetch: 0,
    reloadOptions: [] as Array<
      Parameters<LaunchUpdateSource["reloadAsync"]>[0] | undefined
    >,
  };
  const updates: LaunchUpdateSource = {
    isEmbeddedLaunch,
    checkForUpdateAsync: () => {
      calls.check += 1;
      return check();
    },
    fetchUpdateAsync: () => {
      calls.fetch += 1;
      return fetch();
    },
    reloadAsync: (options) => {
      calls.reloadOptions.push(options);
      return reload(options);
    },
  };
  return { calls, updates };
};

describe("shouldCheckLaunchUpdate", () => {
  test("skips a second blocking check when the APK checks on launch", () => {
    expect(
      shouldCheckLaunchUpdate({
        platform: "android",
        checkAutomatically: "ON_LOAD",
        otaUpdatesEnabled: true,
        restartCount: 0,
      })
    ).toBeFalse();
  });

  test("checks on a native cold start when expo-updates is enabled", () => {
    expect(
      shouldCheckLaunchUpdate({
        checkAutomatically: "ON_ERROR_RECOVERY",
        platform: "android",
        otaUpdatesEnabled: true,
        restartCount: 0,
      })
    ).toBeTrue();
    expect(
      shouldCheckLaunchUpdate({
        checkAutomatically: "ON_ERROR_RECOVERY",
        platform: "ios",
        otaUpdatesEnabled: true,
        restartCount: 0,
      })
    ).toBeTrue();
  });

  test("skips after a reload so a freshly applied update launches straight in", () => {
    expect(
      shouldCheckLaunchUpdate({
        checkAutomatically: "ON_ERROR_RECOVERY",
        platform: "android",
        otaUpdatesEnabled: true,
        restartCount: 1,
      })
    ).toBeFalse();
  });

  test("skips on web and when expo-updates is disabled", () => {
    expect(
      shouldCheckLaunchUpdate({
        checkAutomatically: "ON_ERROR_RECOVERY",
        platform: "web",
        otaUpdatesEnabled: true,
        restartCount: 0,
      })
    ).toBeFalse();
    expect(
      shouldCheckLaunchUpdate({
        checkAutomatically: "ON_ERROR_RECOVERY",
        platform: "android",
        otaUpdatesEnabled: false,
        restartCount: 0,
      })
    ).toBeFalse();
  });
});

describe("runLaunchUpdate", () => {
  test("finishes silently without entering updating when no update is available", async () => {
    const phases: LaunchUpdatePhase[] = [];
    const late: ReadyUpdate[] = [];
    const { calls, updates } = makeSource({
      check: async () => unavailable,
    });

    await Effect.runPromise(
      runLaunchUpdate({
        updates,
        onPhase: (phase) => phases.push(phase),
        onLateReadyUpdate: (update) => late.push(update),
      })
    );

    expect(phases).toEqual(["done"]);
    expect(late).toEqual([]);
    expect(calls).toEqual({ check: 1, fetch: 0, reloadOptions: [] });
  });

  test("switches to updating, downloads, and reloads with the navy reload screen when an update is available", async () => {
    const phases: LaunchUpdatePhase[] = [];
    const late: ReadyUpdate[] = [];
    const { calls, updates } = makeSource({
      check: async () => available,
      fetch: async () => fetchedNew,
    });

    await Effect.runPromise(
      runLaunchUpdate({
        updates,
        onPhase: (phase) => phases.push(phase),
        onLateReadyUpdate: (update) => late.push(update),
      })
    );

    // Stays in "updating" until native restarts the JS runtime.
    expect(phases).toEqual(["updating"]);
    expect(late).toEqual([]);
    expect(calls.check).toBe(1);
    expect(calls.fetch).toBe(1);
    expect(calls.reloadOptions).toEqual([
      { reloadScreenOptions: updateReloadScreenOptions },
    ] satisfies Array<
      { reloadScreenOptions: Updates.ReloadScreenOptions } | undefined
    >);
  });

  test("applies a rollback with the updating screen when running a downloaded update", async () => {
    const phases: LaunchUpdatePhase[] = [];
    const { calls, updates } = makeSource({
      isEmbeddedLaunch: false,
      check: async () => rollBack,
      fetch: async () => fetchedRollBack,
    });

    await Effect.runPromise(
      runLaunchUpdate({
        updates,
        onPhase: (phase) => phases.push(phase),
        onLateReadyUpdate: () => undefined,
      })
    );

    expect(phases).toEqual(["updating"]);
    expect(calls.fetch).toBe(1);
    expect(calls.reloadOptions).toHaveLength(1);
  });

  test("opens immediately and records a rollback quietly when already running the embedded update", async () => {
    const phases: LaunchUpdatePhase[] = [];
    const late: ReadyUpdate[] = [];
    const fetchStarted = deferred<void>();
    const pendingFetch = deferred<FetchResult>();
    const { calls, updates } = makeSource({
      isEmbeddedLaunch: true,
      check: async () => rollBack,
      fetch: () => {
        fetchStarted.resolve();
        return pendingFetch.promise;
      },
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          runLaunchUpdate({
            updates,
            onPhase: (phase) => phases.push(phase),
            onLateReadyUpdate: (update) => late.push(update),
          })
        );
        yield* Effect.promise(() => fetchStarted.promise);
        // Opens the app without showing the updating screen while the fetch runs.
        expect(phases).toEqual(["done"]);
        expect(calls.fetch).toBe(1);

        pendingFetch.resolve(fetchedRollBack);
        yield* Fiber.join(fiber);
      })
    );

    expect(phases).toEqual(["done"]);
    expect(late).toEqual([]);
    expect(calls.reloadOptions).toEqual([]);
  });

  test("offers a newly published update if one arrives during a quiet embedded rollback fetch", async () => {
    const phases: LaunchUpdatePhase[] = [];
    const late: ReadyUpdate[] = [];
    const { calls, updates } = makeSource({
      isEmbeddedLaunch: true,
      check: async () => rollBack,
      fetch: async () => fetchedNew,
    });

    await Effect.runPromise(
      runLaunchUpdate({
        updates,
        onPhase: (phase) => phases.push(phase),
        onLateReadyUpdate: (update) => late.push(update),
      })
    );

    expect(phases).toEqual(["done"]);
    expect(late).toEqual([{ kind: "update", updateId: "update-a" }]);
    expect(calls.reloadOptions).toEqual([]);
  });

  test("opens without reloading when a check saw an update but a rollback landed before fetch on an embedded launch", async () => {
    const phases: LaunchUpdatePhase[] = [];
    const late: ReadyUpdate[] = [];
    const { calls, updates } = makeSource({
      isEmbeddedLaunch: true,
      check: async () => available,
      fetch: async () => fetchedRollBack,
    });

    await Effect.runPromise(
      runLaunchUpdate({
        updates,
        onPhase: (phase) => phases.push(phase),
        onLateReadyUpdate: (update) => late.push(update),
      })
    );

    expect(phases).toEqual(["updating", "done"]);
    expect(late).toEqual([]);
    expect(calls.reloadOptions).toEqual([]);
  });

  test("falls back to done when the check fails or throws synchronously", async () => {
    for (const check of [
      () => Promise.reject(new Error("offline")),
      () => {
        throw new Error("updates disabled");
      },
    ]) {
      const phases: LaunchUpdatePhase[] = [];
      const { calls, updates } = makeSource({ check });
      await Effect.runPromise(
        runLaunchUpdate({
          updates,
          onPhase: (phase) => phases.push(phase),
          onLateReadyUpdate: () => undefined,
        })
      );
      expect(phases).toEqual(["done"]);
      expect(calls.fetch).toBe(0);
    }
  });

  test("falls back to done when the manifest check exceeds its timeout and ignores a late response", async () => {
    const phases: LaunchUpdatePhase[] = [];
    const pendingCheck = deferred<CheckResult>();
    const { calls, updates } = makeSource({
      check: () => pendingCheck.promise,
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          runLaunchUpdate({
            updates,
            onPhase: (phase) => phases.push(phase),
            onLateReadyUpdate: () => undefined,
          })
        );
        yield* TestClock.adjust(launchCheckTimeoutMs - 1);
        expect(phases).toEqual([]);

        yield* TestClock.adjust(1);
        yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestClock.layer()))
    );

    expect(phases).toEqual(["done"]);
    pendingCheck.resolve(available);
    await Promise.resolve();
    expect(calls.fetch).toBe(0);
    expect(calls.reloadOptions).toEqual([]);
  });

  test("falls back to done when the download fails or brings nothing new", async () => {
    for (const fetch of [
      () => Promise.reject(new Error("signature rejected")),
      async () => fetchedNothingNew,
    ]) {
      const phases: LaunchUpdatePhase[] = [];
      const late: ReadyUpdate[] = [];
      const { calls, updates } = makeSource({
        check: async () => available,
        fetch,
      });
      await Effect.runPromise(
        runLaunchUpdate({
          updates,
          onPhase: (phase) => phases.push(phase),
          onLateReadyUpdate: (update) => late.push(update),
        })
      );
      expect(phases).toEqual(["updating", "done"]);
      expect(late).toEqual([]);
      expect(calls.reloadOptions).toEqual([]);
    }
  });

  test("enters the app when a download outlasts the launch wait and surfaces it once it finishes", async () => {
    const phases: LaunchUpdatePhase[] = [];
    const late: ReadyUpdate[] = [];
    const pendingFetch = deferred<FetchResult>();
    const { calls, updates } = makeSource({
      check: async () => available,
      fetch: () => pendingFetch.promise,
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          runLaunchUpdate({
            updates,
            onPhase: (phase) => phases.push(phase),
            onLateReadyUpdate: (update) => late.push(update),
          })
        );
        yield* TestClock.adjust(launchDownloadTimeoutMs - 1);
        expect(phases).toEqual(["updating"]);

        yield* TestClock.adjust(1);
        expect(phases).toEqual(["updating", "done"]);
        expect(late).toEqual([]);

        // The background download completes after the user is already in the app.
        pendingFetch.resolve(fetchedNew);
        yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestClock.layer()))
    );

    expect(phases).toEqual(["updating", "done"]);
    expect(late).toEqual([{ kind: "update", updateId: "update-a" }]);
    expect(calls.reloadOptions).toEqual([]);
  });

  test("falls back to done and hands the ready update to the prompt if reloading fails", async () => {
    const phases: LaunchUpdatePhase[] = [];
    const late: ReadyUpdate[] = [];
    const { updates } = makeSource({
      check: async () => available,
      fetch: async () => fetchedNew,
      reload: () => Promise.reject(new Error("cannot reload")),
    });

    await Effect.runPromise(
      runLaunchUpdate({
        updates,
        onPhase: (phase) => phases.push(phase),
        onLateReadyUpdate: (update) => late.push(update),
      })
    );

    expect(phases).toEqual(["updating", "done"]);
    expect(late).toEqual([{ kind: "update", updateId: "update-a" }]);
  });
});
