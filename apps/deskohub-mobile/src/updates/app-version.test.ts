import { expect, test } from "bun:test";
import {
  type MobileUpgradeRequired,
  mobileAppVersionHeader,
} from "@deskohub/workspace-customer-api/mobile-version";
import { Effect, Layer } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import {
  checkCompatibility,
  createRequirements,
  jsApiVersion,
  requirements,
  versionedApi,
} from "./app-version";

const js: MobileUpgradeRequired = {
  _tag: "UpgradeRequired",
  reason: "js",
  minSupportedJsApiVersion: jsApiVersion + 1,
  minSupportedVersionCode: 1,
};
test("a stale config cannot undo an API native requirement", () => {
  const store = createRequirements();
  const received: MobileUpgradeRequired[] = [];
  const stop = store.subscribe(() => {
    const value = store.get();
    if (value) received.push(value);
  });
  const native = {
    ...js,
    reason: "native" as const,
    minSupportedVersionCode: 3,
  };
  store.report(native);
  store.report(js);
  store.report({ ...js, minSupportedJsApiVersion: 8 });
  stop();
  expect(received).toEqual([
    native,
    { ...native, minSupportedJsApiVersion: 8 },
  ]);
});
test("version headers and upgrade reports are scoped to the Workspace origin", async () => {
  const store = createRequirements();
  const origin = "https://workspace.test";
  const seen: (string | null)[] = [];
  const fetch = Object.assign(
    (_input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get(mobileAppVersionHeader));
      return Promise.resolve(Response.json(js, { status: 426 }));
    },
    { preconnect: globalThis.fetch.preconnect }
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      const client = versionedApi(
        origin,
        "23",
        store.report
      )(yield* HttpClient.HttpClient);
      yield* client.get("https://elsewhere.test/");
      expect(store.get()).toBeUndefined();
      yield* client.get(`${origin}/api/customer`);
    }).pipe(
      Effect.provide(
        FetchHttpClient.layer.pipe(
          Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch))
        )
      )
    )
  );
  expect(seen).toEqual([null, `23/${jsApiVersion}`]);
  expect(store.get()).toEqual(js);
});

test("startup reads both floors and prioritizes the native runtime", async () => {
  const fetch = Object.assign(
    (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).get(mobileAppVersionHeader)).toBe(
        `21/${jsApiVersion}`
      );
      return Promise.resolve(
        Response.json({
          mobile: {
            minSupportedVersionCode: 22,
            minSupportedJsApiVersion: jsApiVersion + 1,
          },
        })
      );
    },
    { preconnect: globalThis.fetch.preconnect }
  );
  await Effect.runPromise(
    checkCompatibility("https://workspace.test/api/v1/config", "21").pipe(
      Effect.provide(
        FetchHttpClient.layer.pipe(
          Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch))
        )
      )
    )
  );
  expect(requirements.get()).toEqual({
    ...js,
    reason: "native",
    minSupportedVersionCode: 22,
  });
});
