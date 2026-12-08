import "@/shared/testing/workspace-test-env";

import { expect, mock, test } from "bun:test";
import { BackendUnavailable } from "@deskohub/workspace-rpc";
import { Effect } from "effect";
import { NextRequest } from "next/server";
import { captureWorkspaceLogs } from "@/shared/testing/workspace-telemetry.test-utils";

let transport: "local" | "rpc" = "rpc";
const previewModule = await import(
  "@/shared/rpc/workspace-backend-preview.server"
);
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...previewModule,
  accountBackend: Effect.suspend(() =>
    Effect.succeed({ transport, preview: undefined })
  ),
}));

// The local read stands in for the production session read.
const localReadModule = await import(
  "@deskohub/workspace-backend/features/account/backend/saved-locale-preference"
);
mock.module(
  "@deskohub/workspace-backend/features/account/backend/saved-locale-preference",
  () => ({
    ...localReadModule,
    findSavedLocalePreference: Effect.succeed("de-DE" as const),
  })
);

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
type RpcClient = Effect.Success<
  ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
>;
type LocaleClient = Pick<RpcClient, "accountSavedLocalePreference">;

const callers: Array<Parameters<typeof rpcModule.withWorkspaceRpcClient>[0]> =
  [];
let answer: ReturnType<LocaleClient["accountSavedLocalePreference"]> =
  Effect.succeed("en-US");
const remote = mock(
  (
    caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (client: LocaleClient) => Effect.Effect<unknown, unknown>
  ) => {
    callers.push(caller);
    return run({ accountSavedLocalePreference: () => answer });
  }
);
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: remote,
}));

// The proxy's own reader, which applies the preference to the page.
const { readPageLocalePreference } = await import(
  "@/features/i18n/server/page-locale-preference.server"
);

const workspaceLogs = captureWorkspaceLogs();
const reportedReadFailures = () =>
  workspaceLogs
    .records()
    .filter((record) =>
      JSON.stringify(record).includes("account.locale-preference.read")
    );

const sessionCookie = "__Secure-better-auth.session_token=synthetic-session";

/** A page load as the proxy receives it. */
const pageRequest = (cookie = sessionCookie) =>
  new NextRequest("https://workspace.deskohub.test/cs-CZ/faq", {
    headers: {
      cookie: `${cookie}; NEXT_LOCALE=cs-CZ; ph_synthetic_posthog=synthetic`,
      "user-agent": "Synthetic browser",
    },
  });

const readPreference = (cookie?: string) => {
  const request = pageRequest(cookie);
  return readPageLocalePreference(request.headers, request.nextUrl);
};

test("reads the preference here under the default local transport", async () => {
  transport = "local";
  const calls = remote.mock.calls.length;
  try {
    await expect(readPreference()).resolves.toBe("de-DE");
  } finally {
    transport = "rpc";
  }
  expect(remote.mock.calls.length).toBe(calls);
});

test("applies the backend's saved preference to the page", async () => {
  answer = Effect.succeed("en-US");
  await expect(readPreference()).resolves.toBe("en-US");
});

test("forwards only the session cookie from the proxy's request", async () => {
  answer = Effect.succeed("en-US");
  await readPreference();
  expect(callers.at(-1)?.cookie).toBe(sessionCookie);
});

test("asks the backend nothing without a session cookie", async () => {
  const calls = remote.mock.calls.length;
  await expect(readPreference("guest=synthetic")).resolves.toBeUndefined();
  expect(remote.mock.calls.length).toBe(calls);
});

test("answers no preference when the backend has none", async () => {
  answer = Effect.succeed(null);
  await expect(readPreference()).resolves.toBeUndefined();
});

test.each([
  {
    name: "a failed backend call",
    failing: Effect.fail(new BackendUnavailable({ reason: "protocol" })),
  },
  { name: "a backend call past its deadline", failing: Effect.never },
])(
  "logs $name and answers no preference",
  async ({ failing }) => {
    answer = failing;
    workspaceLogs.reset();
    await expect(readPreference()).resolves.toBeUndefined();
    expect(reportedReadFailures()).toHaveLength(1);
  },
  10_000
);
