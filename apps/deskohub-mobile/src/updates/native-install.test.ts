import { expect, test } from "bun:test";
import { Effect } from "effect";
import type { ApkUpdater } from "./apk-updater";
import { installVerifiedApk, prepareOptionalApk } from "./native-install";
import type { NativeUpdateOffer } from "./native-release";
import { UpdateUnavailable } from "./update-actions";
import type { UpdateActivity } from "./update-activity";

const offer: NativeUpdateOffer = {
  versionName: "1.2.3",
  versionCode: 1_002_003,
  apkSha256: "a".repeat(64),
  sizeBytes: 120,
};

const makeUpdater = (
  overrides: Partial<ApkUpdater> = {},
  events: string[] = []
): ApkUpdater =>
  ({
    isOnUnmeteredNetwork: () => Effect.succeed(true),
    cachedPath: () => Effect.succeed(null),
    download: (_offer, url, unmeteredOnly) => {
      events.push(`download:${url}:${unmeteredOnly}`);
      return Effect.succeed("/cache/updates/1002003.apk");
    },
    canInstall: () => Effect.succeed(true),
    openPermissionSettings: () => Effect.void,
    install: (path) => {
      events.push(`install:${path}`);
      return Effect.void;
    },
    openInstaller: () => Effect.void,
    listen: (_versionCode, onProgress) => {
      events.push("listen");
      onProgress(0.5);
      return { remove: () => events.push("unlisten") };
    },
    ...overrides,
  }) as ApkUpdater;

test("prepares a verified optional APK on an unmetered network", async () => {
  const events: string[] = [];
  const result = await Effect.runPromise(
    prepareOptionalApk(makeUpdater({}, events), offer)
  );

  expect(result).toBe(offer);
  expect(events).toEqual([
    "download:https://workspace.deskohub.cz/android/download/deskohub-1.2.3.apk:true",
  ]);
});

test("leaves older offers available without attempting unverified prefetch", async () => {
  const events: string[] = [];
  const legacy = {
    versionName: offer.versionName,
    versionCode: offer.versionCode,
  };

  const result = await Effect.runPromise(
    prepareOptionalApk(makeUpdater({}, events), legacy as NativeUpdateOffer)
  );

  expect(result).toBe(legacy);
  expect(events).toEqual([]);
});

test("reports download progress and installs the verified cached APK", async () => {
  const events: string[] = [];
  const activities: UpdateActivity[] = [];
  const updater = makeUpdater(
    { cachedPath: () => Effect.succeed("/cache/updates/1002003.apk") },
    events
  );

  const result = await Effect.runPromise(
    installVerifiedApk({
      updater,
      offer,
      reportActivity: (activity) => activities.push(activity),
      resume: false,
    })
  );

  expect(result).toBe("installed");
  expect(activities).toEqual([{ kind: "working" }]);
  expect(events).toEqual(["install:/cache/updates/1002003.apk"]);
});

test("asks for install permission after a verified download", async () => {
  const events: string[] = [];
  const activities: UpdateActivity[] = [];
  const updater = makeUpdater(
    {
      canInstall: () => Effect.succeed(false),
      openPermissionSettings: () => {
        events.push("permission-settings");
        return Effect.void;
      },
    },
    events
  );

  const result = await Effect.runPromise(
    installVerifiedApk({
      updater,
      offer,
      reportActivity: (activity) => activities.push(activity),
      resume: false,
    })
  );

  expect(result).toBe("permission");
  expect(activities).toEqual([
    { kind: "downloading", fraction: 0 },
    { kind: "downloading", fraction: 0.5 },
  ]);
  expect(events).toContain("permission-settings");
  expect(events).toContain("unlisten");
});

test("does not resume when install permission remains disabled", async () => {
  const events: string[] = [];
  const result = await Effect.runPromise(
    installVerifiedApk({
      updater: makeUpdater({ canInstall: () => Effect.succeed(false) }, events),
      offer,
      reportActivity: () => undefined,
      resume: true,
    })
  );

  expect(result).toBe("denied");
  expect(events).toEqual([]);
});

test("refuses required installs without complete verification metadata", async () => {
  const legacy = {
    versionName: offer.versionName,
    versionCode: offer.versionCode,
  };
  const result = await Effect.runPromiseExit(
    installVerifiedApk({
      updater: makeUpdater(),
      offer: legacy as NativeUpdateOffer,
      reportActivity: () => undefined,
      resume: false,
    })
  );

  expect(result._tag).toBe("Failure");
});

test.each([true, false])(
  "a failed prefetch waits for the next check unless data became metered (still unmetered %s)",
  async (stillUnmetered) => {
    let first = true;
    const updater = makeUpdater({
      isOnUnmeteredNetwork: () => {
        const result = first || stillUnmetered;
        first = false;
        return Effect.succeed(result);
      },
      download: () => Effect.fail(new UpdateUnavailable()),
    });
    const result = await Effect.runPromiseExit(
      prepareOptionalApk(updater, offer)
    );
    expect(result._tag).toBe(stillUnmetered ? "Failure" : "Success");
  }
);
