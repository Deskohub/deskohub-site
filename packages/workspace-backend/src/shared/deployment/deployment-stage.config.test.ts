import { describe, expect, test } from "bun:test";
import { ConfigProvider, Effect, Exit } from "effect";
import { deploymentStageConfig } from "./deployment-stage.config";

const stageFrom = (environment: Readonly<Record<string, string>>) =>
  Effect.runSyncExit(
    deploymentStageConfig.pipe(
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown(environment))
      )
    )
  );

describe("deploymentStageConfig", () => {
  test("prefers the host's deployment stage over Vercel's", () => {
    expect(
      stageFrom({
        WORKSPACE_DEPLOYMENT_STAGE: "production",
        VERCEL_ENV: "preview",
      })
    ).toEqual(Exit.succeed("production"));
  });

  test.each(["production", "preview", "development"])(
    "keeps Vercel's %s stage where the host sets none",
    (stage) => {
      expect(stageFrom({ VERCEL_ENV: stage })).toEqual(Exit.succeed(stage));
    }
  );

  test.each<Readonly<Record<string, string>>>([
    { WORKSPACE_DEPLOYMENT_STAGE: "sandbox" },
    {},
  ])("refuses a stage that is not a deployment stage", (environment) => {
    expect(Exit.isFailure(stageFrom(environment))).toBe(true);
  });
});
