import { expect, test } from "bun:test";
import { ConfigProvider, Effect, Layer, Option } from "effect";
import { ContainerCustomerAvatarSettings } from "./customer-avatar-assets";
import { CustomerAvatarSettings } from "./customer-avatar-storage";

const namespaceFor = (settings: Record<string, string>) =>
  Effect.runPromise(
    Effect.map(CustomerAvatarSettings, ({ namespace }) => namespace).pipe(
      Effect.provide(
        ContainerCustomerAvatarSettings.pipe(
          Layer.provide(
            ConfigProvider.layer(ConfigProvider.fromEnvRecord(settings))
          )
        )
      )
    )
  );

const cases: ReadonlyArray<{
  readonly settings: Record<string, string>;
  readonly expected: Option.Option<string>;
}> = [
  {
    settings: { WORKSPACE_DEPLOYMENT_STAGE: "production" },
    expected: Option.some("avatars/production"),
  },
  {
    settings: {
      WORKSPACE_DEPLOYMENT_STAGE: "preview",
      WORKSPACE_REVISION_SHA: "abc123",
    },
    expected: Option.some("avatars/preview/abc123"),
  },
  {
    settings: {
      WORKSPACE_DEPLOYMENT_STAGE: "preview",
      WORKSPACE_PREVIEW_COMMIT_SHA: "def456",
    },
    expected: Option.some("avatars/preview/def456"),
  },
  {
    settings: {
      WORKSPACE_DEPLOYMENT_STAGE: "preview",
      WORKSPACE_REVISION_SHA: "abc123",
      WORKSPACE_PREVIEW_COMMIT_SHA: "def456",
    },
    expected: Option.some("avatars/preview/abc123"),
  },
  {
    settings: {
      WORKSPACE_DEPLOYMENT_STAGE: "preview",
      K_REVISION: "workspace-api-00001-abc",
    },
    expected: Option.none(),
  },
  { settings: {}, expected: Option.none() },
];

test.each(cases)(
  "derives the container's avatar namespace from $settings",
  async ({ settings, expected }) => {
    expect(await namespaceFor(settings)).toEqual(expected);
  }
);
