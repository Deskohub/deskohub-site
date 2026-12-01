import { expect, test } from "bun:test";
import { Result } from "effect";
import { resolveWorkspaceHostCallbackOrigin } from "./workspace-url.config";

const originOf = (
  settings: Parameters<typeof resolveWorkspaceHostCallbackOrigin>[0]
) =>
  Result.map(resolveWorkspaceHostCallbackOrigin(settings), (url) => url.origin);

test("resolves the callback origin from the host settings", () => {
  expect(
    originOf({ VERCEL_ENV: "preview", VERCEL_URL: "preview-a.vercel.app" })
  ).toEqual(Result.succeed("https://preview-a.vercel.app"));
  expect(
    originOf({
      VERCEL_ENV: "production",
      VERCEL_URL: "deployment-a.vercel.app",
      VERCEL_PROJECT_PRODUCTION_URL: "workspace.example.test",
    })
  ).toEqual(Result.succeed("https://workspace.example.test"));
});

test("fails without a deployment host", () => {
  expect(
    Result.isFailure(
      resolveWorkspaceHostCallbackOrigin({ VERCEL_ENV: "preview" })
    )
  ).toBe(true);
});
