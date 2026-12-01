import { expect, test } from "bun:test";
import { ConfigProvider, Effect } from "effect";
import {
  vercelPreviewProtectionBypassSecret,
  withVercelPreviewProtectionBypass,
} from "./vercel-preview-protection-bypass";

const run = <A>(
  effect: Effect.Effect<A>,
  environment: Record<string, string>
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown(environment))
      )
    )
  );

const bypassSecret = "synthetic-bypass-secret";

test("carries the bypass secret outside production", async () => {
  const environment = {
    VERCEL_ENV: "preview",
    VERCEL_AUTOMATION_BYPASS_SECRET: bypassSecret,
  };
  expect(await run(vercelPreviewProtectionBypassSecret, environment)).toBe(
    bypassSecret
  );
  const url = await run(
    withVercelPreviewProtectionBypass(new URL("https://deskohub.test/a"), {
      setBypassCookie: true,
    }),
    environment
  );
  expect(url.searchParams.get("x-vercel-protection-bypass")).toBe(bypassSecret);
  expect(url.searchParams.get("x-vercel-set-bypass-cookie")).toBe("true");
});

test("leaves production links alone", async () => {
  const url = await run(
    withVercelPreviewProtectionBypass(new URL("https://deskohub.test/a")),
    { VERCEL_ENV: "production", VERCEL_AUTOMATION_BYPASS_SECRET: bypassSecret }
  );
  expect(url.search).toBe("");
});
