import { describe, expect, test } from "bun:test";
import { ConfigProvider, Effect } from "effect";
import {
  getRuntimeMarketingPreferencesAccessUrl,
  getRuntimeMarketingPreferencesPlaceholderUrl,
} from "./marketing-preferences-access-url";

const syntheticBypassSecret = "synthetic-preferences-bypass-secret";
const developmentHost = {
  VERCEL_ENV: "development",
  WORKSPACE_PUBLIC_ORIGIN: "http://deskohub.test",
};
const previewHost = {
  VERCEL_ENV: "preview",
  VERCEL_URL: "preview.deskohub.test",
  VERCEL_AUTOMATION_BYPASS_SECRET: syntheticBypassSecret,
};

const runOn = <A, E>(
  host: Readonly<Record<string, string>>,
  effect: Effect.Effect<A, E>
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(host)))
    )
  );

describe("getRuntimeMarketingPreferencesAccessUrl", () => {
  test("links the access route on the running deployment's origin, carrying the token", async () => {
    const url = new URL(
      await runOn(
        developmentHost,
        getRuntimeMarketingPreferencesAccessUrl("a+b/c")
      )
    );

    expect(url.origin).toBe("http://deskohub.test");
    expect(url.pathname).toBe("/marketing-preferences/access");
    expect(url.searchParams.getAll("token")).toEqual(["a+b/c"]);
    expect(url.searchParams.has("x-vercel-protection-bypass")).toBe(false);
  });

  test("lets a recipient through preview protection", async () => {
    const url = new URL(
      await runOn(previewHost, getRuntimeMarketingPreferencesAccessUrl("token"))
    );

    expect(url.origin).toBe("https://preview.deskohub.test");
    expect(url.searchParams.get("x-vercel-protection-bypass")).toBe(
      syntheticBypassSecret
    );
    expect(url.searchParams.get("x-vercel-set-bypass-cookie")).toBe("true");
  });

  test("carries no bypass in production", async () => {
    const url = new URL(
      await runOn(
        {
          ...previewHost,
          VERCEL_ENV: "production",
          VERCEL_PROJECT_PRODUCTION_URL: "workspace.deskohub.test",
        },
        getRuntimeMarketingPreferencesAccessUrl("token")
      )
    );

    expect(url.origin).toBe("https://workspace.deskohub.test");
    expect([...url.searchParams.keys()]).toEqual(["token"]);
  });

  test("fails when the deployment has no origin", async () => {
    await expect(
      runOn(
        { VERCEL_ENV: "preview" },
        getRuntimeMarketingPreferencesAccessUrl("token")
      )
    ).rejects.toThrow();
  });
});

describe("getRuntimeMarketingPreferencesPlaceholderUrl", () => {
  test("links the access route without a preview protection bypass", async () => {
    const url = new URL(
      await runOn(previewHost, getRuntimeMarketingPreferencesPlaceholderUrl)
    );

    expect(url.origin).toBe("https://preview.deskohub.test");
    expect(url.pathname).toBe("/marketing-preferences/access");
    expect([...url.searchParams.entries()]).toEqual([["token", "preview"]]);
  });
});
