import "@/shared/testing/workspace-test-env";

import { expect, mock, test } from "bun:test";
import { baseLocale } from "@deskohub/i18n/locale-registry";
import type { AnonymousCaller } from "@deskohub/workspace-rpc";
import type {
  DotyposCustomerSourcePage,
  DotyposCustomerSourceRequest,
} from "@deskohub/workspace-rpc/analytics-warehouse";
import { ConfigProvider, Effect, Redacted } from "effect";

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
const backendModule = await import(
  "@deskohub/workspace-backend/features/analytics-warehouse/dotypos-customer-source"
);
const emptyPage: typeof DotyposCustomerSourcePage.Encoded = {
  results: [],
  next_cursor: null,
};
const local = mock((_payload: typeof DotyposCustomerSourceRequest.Type) =>
  Effect.succeed(emptyPage)
);
const dotyposCustomerSource = mock(
  (_payload: typeof DotyposCustomerSourceRequest.Type) =>
    Effect.succeed(emptyPage)
);
const remote = mock(
  (
    _caller: AnonymousCaller,
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    use: (client: {
      dotyposCustomerSource: typeof dotyposCustomerSource;
    }) => ReturnType<typeof dotyposCustomerSource>
  ) => use({ dotyposCustomerSource })
);

mock.module(
  "@deskohub/workspace-backend/features/analytics-warehouse/dotypos-customer-source",
  () => ({ ...backendModule, serveDotyposCustomerSource: local })
);
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: remote,
}));
const { readDotyposCustomerSourceWithTransport } = await import(
  "./dotypos-customer-source-transport.server"
);
const payload: typeof DotyposCustomerSourceRequest.Type = {
  authorization: Redacted.make("Bearer synthetic-source-token"),
  since: "2026-10-01T12:00:00.000Z",
};

test.each([
  { setting: undefined, expected: "local" },
  { setting: "local", expected: "local" },
  { setting: "rpc", expected: "rpc" },
])(
  "dispatches Dotypos customer source reads to $expected for $setting",
  async ({ setting, expected }) => {
    local.mockClear();
    remote.mockClear();
    dotyposCustomerSource.mockClear();
    const config = ConfigProvider.fromEnvRecord({
      VERCEL_ENV: "production",
      // The local path's pool connects lazily; nothing reaches it here.
      DATABASE_URL:
        "postgresql://postgres@127.0.0.1:1/postgres?sslmode=disable",
      ...(setting && { WORKSPACE_ANALYTICS_WAREHOUSE_TRANSPORT: setting }),
    });

    const page = await Effect.runPromise(
      readDotyposCustomerSourceWithTransport(payload).pipe(
        Effect.provide(ConfigProvider.layer(config))
      )
    );

    expect(page).toEqual(emptyPage);
    if (expected === "local") {
      expect(local).toHaveBeenCalledWith(payload);
      expect(remote).not.toHaveBeenCalled();
    } else {
      expect(local).not.toHaveBeenCalled();
      expect(remote).toHaveBeenCalledWith(
        expect.objectContaining({ locale: baseLocale }),
        undefined,
        expect.any(Function)
      );
      expect(remote.mock.calls[0]?.[0]).not.toHaveProperty("cookie");
      expect(dotyposCustomerSource).toHaveBeenCalledWith(payload);
    }
  }
);

test("fails closed when rpc is set on an unclassified deployment", async () => {
  local.mockClear();
  remote.mockClear();
  const exit = await Effect.runPromiseExit(
    readDotyposCustomerSourceWithTransport(payload).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnvRecord({
            VERCEL_ENV: "development",
            WORKSPACE_DEPLOYMENT_STAGE: "sandbox",
            WORKSPACE_ANALYTICS_WAREHOUSE_TRANSPORT: "rpc",
          })
        )
      )
    )
  );

  expect(exit._tag).toBe("Failure");
  expect(local).not.toHaveBeenCalled();
  expect(remote).not.toHaveBeenCalled();
});
