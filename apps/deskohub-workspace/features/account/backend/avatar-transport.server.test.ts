import "@/shared/testing/workspace-test-env";

import { expect, mock, test } from "bun:test";
import {
  AvatarUnavailable,
  CallerDeletionPending,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Layer } from "effect";
import { CustomerAccountAccessError } from "@/features/account/customer-account";
import { CurrentWorkspaceRequestHeaders } from "@/shared/backend/workspace-request-context";
import { AccountFeatureWithheldError } from "./account-feature-withheld";
import { AccountAvatarReleaseGate } from "./account-release-gates";

const { avatarBackend } = await import(
  "@/shared/rpc/workspace-backend-preview.server"
);

const configFor = (setting: string | undefined) =>
  ConfigProvider.layer(
    ConfigProvider.fromEnvRecord({
      VERCEL_ENV: "production",
      ...(setting && { WORKSPACE_AVATAR_TRANSPORT: setting }),
    })
  );

test.each([
  { setting: undefined, expected: "local" },
  { setting: "local", expected: "local" },
  { setting: "rpc", expected: "rpc" },
])(
  "selects $expected avatar transport for $setting",
  async ({ setting, expected }) => {
    const backend = await Effect.runPromise(
      avatarBackend.pipe(Effect.provide(configFor(setting)))
    );
    expect(backend.transport).toBe(expected);
  }
);

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
let remoteFailure: AvatarUnavailable | CallerDeletionPending | undefined;
type RemoveAvatar = (payload: {
  readonly released: boolean;
}) => Effect.Effect<
  { readonly result: { readonly status: "removed" }; readonly invalidated: [] },
  AvatarUnavailable | CallerDeletionPending
>;
const removals: Array<Parameters<RemoveAvatar>[0]> = [];
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: <A, E>(
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (client: {
      readonly removeAvatar: RemoveAvatar;
    }) => Effect.Effect<A, E>
  ) =>
    run({
      removeAvatar: (payload) =>
        Effect.suspend(() => {
          removals.push(payload);
          return remoteFailure === undefined
            ? Effect.succeed({
                result: { status: "removed" } as const,
                invalidated: [] as const,
              })
            : Effect.fail(remoteFailure);
        }),
    }),
}));

const { avatarUploadsDirectly, removeAvatarOverRpc } = await import(
  "./avatar-transport.server"
);

test.each([
  { setting: undefined, direct: false },
  { setting: "rpc", direct: true },
  { setting: "unknown", direct: true },
])("uploads directly for $setting: $direct", async ({ setting, direct }) => {
  const result = await Effect.runPromise(
    avatarUploadsDirectly.pipe(Effect.provide(configFor(setting)))
  );
  expect(result).toBe(direct);
});

const removeRemotely = (released: boolean) =>
  Effect.runPromise(
    Effect.result(
      removeAvatarOverRpc("en-US").pipe(
        Effect.provideService(CurrentWorkspaceRequestHeaders, new Headers()),
        Effect.provide(
          Layer.merge(
            configFor("rpc"),
            AccountAvatarReleaseGate.fromDecision(released)
          )
        )
      )
    )
  );

test("sends the release decision and returns the backend's outcome", async () => {
  remoteFailure = undefined;
  removals.length = 0;
  const result = await removeRemotely(false);
  expect(result).toMatchObject({
    _tag: "Success",
    success: { status: "removed" },
  });
  expect(removals).toEqual([{ released: false }]);
});

test.each([
  {
    failure: new AvatarUnavailable({ reason: "withheld" }),
    check: (error: { readonly _tag: string }) =>
      error instanceof AccountFeatureWithheldError &&
      error.feature === "avatars",
  },
  {
    failure: new AvatarUnavailable({ reason: "namespace" }),
    check: (error: { readonly _tag: string }) =>
      error instanceof Error &&
      "_tag" in error &&
      error._tag === "CustomerAvatarUnavailableError",
  },
  {
    failure: new CallerDeletionPending(),
    check: (error: { readonly _tag: string }) =>
      error instanceof CustomerAccountAccessError &&
      error.linkReason === "deletion-requested",
  },
])(
  "reads the backend's $failure._tag as the local path raises it",
  async ({ failure, check }) => {
    remoteFailure = failure;
    const result = await removeRemotely(true);
    expect(result._tag).toBe("Failure");
    expect(result._tag === "Failure" && check(result.failure)).toBe(true);
  }
);
