import "@/shared/testing/workspace-test-env";

import { expect, test } from "bun:test";
import { ConfigProvider, Effect } from "effect";
import { authBackend } from "./workspace-backend-preview.server";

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
