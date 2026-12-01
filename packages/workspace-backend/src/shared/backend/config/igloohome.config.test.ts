import { expect, test } from "bun:test";
import { IgloohomeDeviceIdSchema, IgloohomeService } from "@deskohub/igloohome";
import { ConfigProvider, Effect, Exit, Option, Schema } from "effect";
import { WorkspaceIgloohomeLayer } from "./igloohome.config";

const withEnvironment = (env: Record<string, string>) =>
  Effect.provideService(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromEnv({ env })
  );

const issuePin = (env: Record<string, string>) =>
  Effect.runPromiseExit(
    Effect.gen(function* () {
      const igloohome = yield* IgloohomeService;
      return yield* igloohome.issueHourlyAlgoPin({
        deviceId: Schema.decodeUnknownSync(IgloohomeDeviceIdSchema)("device"),
        variance: 1,
        startsAt: "2026-08-13T09:00:00+02:00",
        endsAt: "2026-08-13T17:00:00+02:00",
        accessName: "desk",
      });
    }).pipe(Effect.provide(WorkspaceIgloohomeLayer), withEnvironment(env))
  );

test("outside production the fixture issues the access PIN", async () => {
  const exit = await issuePin({ VERCEL_ENV: "preview" });

  expect(String(Option.getOrUndefined(Exit.getSuccess(exit))?.pin)).toBe(
    "1111111"
  );
});

test("a container stage overrides the Vercel stage", async () => {
  const exit = await issuePin({
    VERCEL_ENV: "production",
    WORKSPACE_DEPLOYMENT_STAGE: "preview",
  });

  expect(String(Option.getOrUndefined(Exit.getSuccess(exit))?.pin)).toBe(
    "1111111"
  );
});

test("production without the Igloohome client fails", async () => {
  const exit = await issuePin({ VERCEL_ENV: "production" });

  expect(Exit.isFailure(exit)).toBe(true);
});
