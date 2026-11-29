import "@/shared/testing/workspace-test-env";

import { expect, test } from "bun:test";
import { ConfigProvider, Effect } from "effect";
import {
  authBackend,
  reservationReadsBackend,
} from "./workspace-backend-preview.server";
import { RequestCaller } from "./workspace-rpc-client.server";

const deploymentHost = "workspace-immutable-preview.vercel.app";

const resolveAuthBackend = (host: string) =>
  Effect.runPromise(
    authBackend.pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnvRecord({
            WORKSPACE_AUTH_TRANSPORT: "rpc",
            VERCEL_ENV: "preview",
            VERCEL_URL: host,
            WORKSPACE_PUBLIC_ORIGIN: "https://canonical-workspace.example.test",
            VERCEL_DEPLOYMENT_ID: "dpl_synthetic",
            VERCEL_GIT_COMMIT_SHA: "a".repeat(40),
            VERCEL_GIT_COMMIT_REF: "feat/auth-preview",
            DATABASE_URL:
              "postgresql://ep-synthetic-pooler.eu.aws.neon.tech/workspace",
          })
        )
      )
    )
  );

test("binds auth preview to Vercel's immutable host despite the generic origin override", async () => {
  const backend = await resolveAuthBackend(deploymentHost);
  expect(backend.transport).toBe("preview-rpc");
  expect(backend.publicOrigin).toBe(`https://${deploymentHost}`);
  expect(backend.preview?.generation).toBeDefined();
});

test("refuses a branch alias in the immutable preview host setting", async () => {
  await expect(
    resolveAuthBackend("workspace-git-branch.vercel.app")
  ).rejects.toThrow();
});

test.each([
  { setting: undefined, expected: "local" },
  { setting: "local", expected: "local" },
  { setting: "rpc", expected: "rpc" },
])(
  "resolves the reservation read transport for $setting",
  async ({ setting, expected }) => {
    const config = ConfigProvider.fromEnvRecord({
      VERCEL_ENV: "production",
      ...(setting && { WORKSPACE_RESERVATION_READS_TRANSPORT: setting }),
    });
    const backend = await Effect.runPromise(
      reservationReadsBackend.pipe(Effect.provide(ConfigProvider.layer(config)))
    );
    expect(backend.transport).toBe(expected);
  }
);

test("public RPC callers carry a locale and a fresh correlation ID without cookies", () => {
  const caller = RequestCaller.public("cs-CZ");
  expect(caller.locale).toBe("cs-CZ");
  expect(caller.correlationId).toMatch(/^[a-f0-9-]{36}$/);
  expect(caller.correlationId).not.toBe(
    RequestCaller.public("cs-CZ").correlationId
  );
  expect(caller).not.toHaveProperty("cookie");
});
