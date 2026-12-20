import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { AgentToolViewDocuments } from "@deskohub/workspace-backend/features/agent-tools/agent-tool-view";
import { runtimeFor } from "@deskohub/workspace-backend/shared/backend/queue/preview-task.test-utils";
import { encodePreviewEnvironmentBinding } from "@deskohub/workspace-cloud-run/preview-environment-binding";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { invokePreviewUnsubscribe } from "@deskohub/workspace-infrastructure/src/preview/preview-rpc.test-utils";
import {
  BackendUnavailable,
  CampaignUnsubscribeRejected,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Exit, Layer, Redacted } from "effect";
import { HttpRouter } from "effect/http";
import { applicationRpcRoutes } from "./application-rpc";
import { previewServiceStartup } from "./preview-service-startup";

const api = applicationRpcRoutes(
  Layer.succeed(AgentToolViewDocuments, new Map())
);

const setup = (prNumber: number) => {
  const { input } = runtimeFor(prNumber);
  const { expected, databaseUrl } = input;
  const host = `workspace-synthetic-${prNumber}.vercel.app`;
  const frontend = {
    databaseUrl,
    expected,
    deploymentOrigin: `https://${host}`,
    env: {
      VERCEL_ENV: "preview",
      VERCEL_GIT_PROVIDER: "github",
      VERCEL_GIT_REPO_ID: String(deskohubRepositoryId),
      VERCEL_GIT_COMMIT_REF: expected.headRef,
      VERCEL_GIT_COMMIT_SHA: expected.commitSha,
      VERCEL_DEPLOYMENT_ID: expected.deploymentId,
      VERCEL_URL: host,
    },
  };
  const binding = encodePreviewEnvironmentBinding({
    expected,
    deployment: {
      id: expected.deploymentId,
      origin: frontend.deploymentOrigin,
    },
  });
  if (!binding) throw new Error("Missing controller handoff");
  return {
    frontend,
    input: {
      binding,
      role: "api" as const,
      env: input.env,
      databaseUrl,
      apiRoutes: api,
    },
    env: { ...input.env, DATABASE_URL: Redacted.value(databaseUrl) },
  };
};

// The verified service template alone cannot start the application's signing services.
test("a database binding without the preview's independent signing configuration cannot start the application", async () => {
  const { input, env } = setup(75);
  const start = (config: Readonly<Record<string, string>>) =>
    Effect.runPromiseExit(
      HttpRouter.toHttpEffect(previewServiceStartup(input)).pipe(
        Effect.asVoid,
        Effect.scoped,
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnvRecord(config)
        )
      )
    );
  expect(Exit.isFailure(await start(env))).toBe(true);
  expect(
    Exit.isFailure(await start({ ...env, BETTER_AUTH_SECRETS: "invalid" }))
  ).toBe(true);
  expect(
    Exit.isSuccess(await start({ ...env, BETTER_AUTH_SECRETS: signer() }))
  ).toBe(true);
});

const signer = () => `1:${randomBytes(32).toString("base64url")}`;

const serve = (prNumber: number) => {
  const { frontend, input, env } = setup(prNumber);
  const routes = previewServiceStartup(input).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({
          ...env,
          BETTER_AUTH_SECRETS: signer(),
        })
      )
    )
  );
  return {
    frontend,
    ...HttpRouter.toWebHandler(routes, { disableLogger: true }),
  };
};

// A synthetic unsigned token goes through the real request decoder, caller layer,
// signing service and typed error serialization. Verification fails before SQL.
test("the verified preview reaches the application's email preferences handler only in its own generation", async () => {
  const left = serve(75);
  const right = serve(76);
  try {
    expect(left.frontend.expected.commitSha).toBe(
      right.frontend.expected.commitSha
    );
    for (const [own, sibling] of [
      [left, right],
      [right, left],
    ] as const) {
      const health = await own.handler(
        new Request("https://worker.invalid/healthz")
      );
      expect(health.status).toBe(200);
      expect(await health.text()).toBe("ok");
      expect(await invokePreviewUnsubscribe(own.frontend, own, own)).toEqual(
        new CampaignUnsubscribeRejected()
      );
      expect(
        await invokePreviewUnsubscribe(own.frontend, own, sibling)
      ).toEqual(new BackendUnavailable({ reason: "http-status", status: 503 }));
      expect(
        await invokePreviewUnsubscribe(own.frontend, own, own, true)
      ).toEqual(new BackendUnavailable({ reason: "protocol", status: 200 }));
    }
  } finally {
    await Promise.all([left.dispose(), right.dispose()]);
  }
});
