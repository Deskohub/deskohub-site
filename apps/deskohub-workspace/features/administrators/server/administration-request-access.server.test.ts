import "@/shared/testing/workspace-test-env";

import { expect, mock, test } from "bun:test";
import {
  AdministrationAccessUnavailable,
  BackendUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { NextRequest } from "next/server";

let transport: "local" | "rpc" = "rpc";
const previewModule = await import(
  "@/shared/rpc/workspace-backend-preview.server"
);
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...previewModule,
  administrationBackend: Effect.suspend(() =>
    Effect.succeed({ transport, preview: undefined })
  ),
}));

// The local read stands in for the session and grant reads.
const currentAdministratorModule = await import(
  "../backend/current-administrator"
);
mock.module("../backend/current-administrator", () => ({
  ...currentAdministratorModule,
  currentAdministratorAccess: Effect.succeed({
    kind: "not-administrator" as const,
  }),
}));
mock.module("./administrator-access-layer.server", () => ({
  administratorAccessLayer: Layer.empty,
}));

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
type RpcClient = Effect.Success<
  ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
>;
type AccessClient = Pick<RpcClient, "currentAdministrationAccess">;

const callers: Array<Parameters<typeof rpcModule.withWorkspaceRpcClient>[0]> =
  [];
let answer: ReturnType<AccessClient["currentAdministrationAccess"]> =
  Effect.succeed("administrator");
const remote = mock(
  (
    caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (client: AccessClient) => Effect.Effect<unknown, unknown>
  ) => {
    callers.push(caller);
    return run({ currentAdministrationAccess: () => answer });
  }
);
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: remote,
}));

const { readAdministrationRequestAccess } = await import(
  "./administration-request-access.server"
);

const sessionCookie = "__Secure-better-auth.session_token=synthetic-session";

/** An administration page load as the proxy receives it. */
const pageRequest = () =>
  new NextRequest("https://workspace.deskohub.test/cs-CZ/admin", {
    headers: {
      cookie: `${sessionCookie}; NEXT_LOCALE=en-US; ph_synthetic_posthog=synthetic`,
      "user-agent": "Synthetic browser",
    },
  });

test("reads the access here under the default local transport", async () => {
  transport = "local";
  const calls = remote.mock.calls.length;
  try {
    await expect(
      readAdministrationRequestAccess(pageRequest().headers)
    ).resolves.toBe("not-administrator");
  } finally {
    transport = "rpc";
  }
  expect(remote.mock.calls.length).toBe(calls);
});

test.each(["administrator", "signed-out", "not-administrator"] as const)(
  "answers the backend's %s access",
  async (access) => {
    answer = Effect.succeed(access);
    await expect(
      readAdministrationRequestAccess(pageRequest().headers)
    ).resolves.toBe(access);
  }
);

test("forwards only the session cookie from the proxy's request", async () => {
  answer = Effect.succeed("administrator");
  await readAdministrationRequestAccess(pageRequest().headers);
  expect(callers.at(-1)?.cookie).toBe(sessionCookie);
});

test.each([
  {
    name: "the backend's read",
    failure: new AdministrationAccessUnavailable(),
  },
  {
    name: "the transport",
    failure: new BackendUnavailable({ reason: "protocol" }),
  },
])("fails when $name fails, so the proxy answers 503", async ({ failure }) => {
  answer = Effect.fail(failure);
  await expect(
    readAdministrationRequestAccess(pageRequest().headers)
  ).rejects.toBeDefined();
});

test("fails a backend call past its deadline, so the proxy answers 503", async () => {
  answer = Effect.never;
  await expect(
    readAdministrationRequestAccess(pageRequest().headers)
  ).rejects.toBeDefined();
}, 20_000);
