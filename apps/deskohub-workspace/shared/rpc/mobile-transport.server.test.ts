import "@/shared/testing/workspace-test-env";

import { expect, mock, test } from "bun:test";
import { baseLocale } from "@deskohub/i18n/locale-registry";
import { ConfigProvider, Effect } from "effect";

const rpcModule = await import("./workspace-rpc-client.server");
const remote = mock<typeof rpcModule.withWorkspaceRpcClient>();
mock.module("./workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: remote,
}));
const { withMobileTransport } = await import("./mobile-transport.server");

test.each([
  { setting: undefined, expected: "local" },
  { setting: "local", expected: "local" },
  { setting: "rpc", expected: "rpc" },
])(
  "dispatches mobile operations to $expected for $setting",
  async ({ setting, expected }) => {
    remote.mockClear();
    remote.mockReturnValue(Effect.succeed("rpc"));
    const local = mock(() => "local");
    const config = ConfigProvider.fromEnvRecord({
      VERCEL_ENV: "production",
      ...(setting && { WORKSPACE_MOBILE_TRANSPORT: setting }),
    });

    const result = await Effect.runPromise(
      withMobileTransport(Effect.sync(local), () => Effect.succeed("rpc")).pipe(
        Effect.provide(ConfigProvider.layer(config))
      )
    );

    expect(result).toBe(expected);
    if (expected === "local") {
      expect(local).toHaveBeenCalled();
      expect(remote).not.toHaveBeenCalled();
    } else {
      expect(local).not.toHaveBeenCalled();
      expect(remote).toHaveBeenCalledWith(
        expect.objectContaining({ locale: baseLocale }),
        undefined,
        expect.any(Function)
      );
      expect(remote.mock.calls[0]?.[0]).not.toHaveProperty("cookie");
    }
  }
);
