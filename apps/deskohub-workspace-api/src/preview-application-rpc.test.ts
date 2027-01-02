import { expect, spyOn, test } from "bun:test";
import { WorkspaceBackendLive } from "@deskohub/workspace-backend";
import { applicationRpcRoutes } from "@deskohub/workspace-backend/application-rpc";
import { AgentToolViewDocuments } from "@deskohub/workspace-backend/features/agent-tools/agent-tool-view";
import { runtimeFor } from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import {
  decodePreviewApplicationSettings,
  generatePreviewApplicationSettings,
  previewApplicationSettingsVariable,
} from "@deskohub/workspace-cloud-run/preview-application-settings";
import { encodePreviewEnvironmentBinding } from "@deskohub/workspace-cloud-run/preview-environment-binding";
import {
  PreviewProbeTransportService,
  preparePreviewRpcTarget,
} from "@deskohub/workspace-cloud-run/preview-probe-exchange";
import {
  deskohubRepositoryId,
  type PreviewProofTarget,
  previewProofIdentity,
} from "@deskohub/workspace-cloud-run/preview-proof-target";
import { invokePreviewUnsubscribe } from "@deskohub/workspace-infrastructure/src/preview/preview-rpc.test-utils";
import {
  BackendUnavailable,
  type Caller,
  CampaignUnsubscribeRejected,
  layerCallerContextClient,
  layerWorkspaceRpcProtocol,
  makeWorkspaceRpcClient,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Layer, Option, Redacted } from "effect";
import { FetchHttpClient, HttpRouter } from "effect/http";
import { previewServiceStartup } from "./preview-service-startup";

const api = applicationRpcRoutes(
  Layer.merge(
    WorkspaceBackendLive,
    Layer.succeed(AgentToolViewDocuments, new Map())
  )
);

const rpcCaller = {
  correlationId: "72823c14-d2de-4a19-94ec-8b70ad590242",
  locale: "cs-CZ",
  clientAddress: Option.none(),
  userAgent: Option.none(),
} satisfies typeof Caller.Service;

const prSettingsCache = new Map<number, string>();
const settingsForPr = (prNumber: number, environmentId: string) => {
  const existing = prSettingsCache.get(prNumber);
  if (existing) return existing;
  const generated = generatePreviewApplicationSettings(environmentId);
  prSettingsCache.set(prNumber, generated);
  return generated;
};

const setup = (
  prNumber: number,
  overrides: {
    readonly deploymentId?: string;
    readonly commitSha?: string;
    readonly deploymentHost?: string;
    readonly settingsText?: string;
  } = {}
) => {
  const { input } = runtimeFor(prNumber);
  const expected: PreviewProofTarget = {
    ...input.expected,
    ...(overrides.deploymentId ? { deploymentId: overrides.deploymentId } : {}),
    ...(overrides.commitSha ? { commitSha: overrides.commitSha } : {}),
  };
  const identity = previewProofIdentity(expected);
  if (!identity) throw new Error("Missing preview identity");
  const environmentId = identity.desired.resources.environment_id;
  const settingsText =
    overrides.settingsText ?? settingsForPr(prNumber, environmentId);
  const service = identity.desired.resources.services.api;
  const env = {
    ...input.env,
    K_SERVICE: service,
    K_REVISION: `${service}-${identity.desired.version.revision_tag}`,
    WORKSPACE_PREVIEW_COMMIT_SHA: expected.commitSha,
    WORKSPACE_PREVIEW_DEPLOYMENT_ID: expected.deploymentId,
    WORKSPACE_PREVIEW_WORKER_ORIGIN: identity.workerOrigin,
  };
  const { databaseUrl } = input;
  const host =
    overrides.deploymentHost ?? `workspace-synthetic-${prNumber}.vercel.app`;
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
    environmentId,
    settingsText,
    frontend,
    input: {
      binding,
      role: "api" as const,
      env,
      databaseUrl,
      apiRoutes: api,
    },
    env: { ...env, DATABASE_URL: Redacted.value(databaseUrl) },
  };
};

// Unverified, malformed, cross-PR or standalone-key inputs fail closed before
// building the application RPC graph or touching customer services.
test("refuses missing, malformed, different-PR, scalar BETTER_AUTH_SECRETS-only and standalone key overrides without building application routes", async () => {
  const pr75 = setup(75);
  const pr76 = setup(76);
  const decoded75 = decodePreviewApplicationSettings(
    pr75.settingsText,
    pr75.environmentId
  );
  if (!decoded75) throw new Error("Missing decoded PR 75 settings");
  const outer = ConfigProvider.layer(
    ConfigProvider.fromEnvRecord({
      ...pr75.env,
      [previewApplicationSettingsVariable]: pr75.settingsText,
      ...decoded75,
      WORKSPACE_PUBLIC_ORIGIN: "https://outer.invalid",
      IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: "outer-device",
    })
  );

  const consoleEntries: string[] = [];
  const spies = (["log", "info", "warn", "error", "debug"] as const).map(
    (method) =>
      spyOn(console, method).mockImplementation((...args: unknown[]) => {
        consoleEntries.push(args.map((arg) => String(arg)).join(" "));
      })
  );

  const runHealth = async (config: Readonly<Record<string, string>>) => {
    let builds = 0;
    const routes = previewServiceStartup({
      ...pr75.input,
      env: config,
      apiRoutes: (path) => {
        builds += 1;
        return api(path);
      },
    }).pipe(Layer.provide(outer), HttpRouter.provideRequest(outer));
    const server = HttpRouter.toWebHandler(routes, { disableLogger: true });
    try {
      const response = await server.handler(
        new Request("https://worker.invalid/healthz")
      );
      return {
        builds,
        status: response.status,
        cacheControl: response.headers.get("cache-control"),
        body: await response.text(),
      };
    } finally {
      await server.dispose();
    }
  };

  try {
    const refusedConfigs: ReadonlyArray<Readonly<Record<string, string>>> = [
      pr75.env,
      { ...pr75.env, [previewApplicationSettingsVariable]: "invalid" },
      { ...pr75.env, [previewApplicationSettingsVariable]: pr76.settingsText },
      { ...pr75.env, BETTER_AUTH_SECRETS: decoded75.BETTER_AUTH_SECRETS },
      {
        ...pr75.env,
        [previewApplicationSettingsVariable]: pr75.settingsText,
        BETTER_AUTH_SECRETS: decoded75.BETTER_AUTH_SECRETS,
      },
      {
        ...pr75.env,
        [previewApplicationSettingsVariable]: pr75.settingsText,
        CHECKOUT_PAY_STATE_KEYS: decoded75.CHECKOUT_PAY_STATE_KEYS,
      },
      {
        ...pr75.env,
        [previewApplicationSettingsVariable]: pr75.settingsText,
        RESERVATION_ACCESS_TOKEN_SECRET:
          decoded75.RESERVATION_ACCESS_TOKEN_SECRET,
      },
      {
        ...pr75.env,
        [previewApplicationSettingsVariable]: pr75.settingsText,
        ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: "PREVIEW_V1",
      },
      {
        ...pr75.env,
        [previewApplicationSettingsVariable]: pr75.settingsText,
        ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1:
          decoded75.ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1,
      },
      {
        ...pr75.env,
        [previewApplicationSettingsVariable]: pr75.settingsText,
        ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_K202608:
          decoded75.ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1,
      },
    ];
    for (const config of refusedConfigs) {
      expect(await runHealth(config)).toEqual({
        builds: 0,
        status: 503,
        cacheControl: "private, no-store",
        body: "",
      });
    }

    expect(
      await runHealth({
        ...pr75.env,
        [previewApplicationSettingsVariable]: pr75.settingsText,
        WORKSPACE_PUBLIC_ORIGIN: "https://caller.invalid",
        IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: "caller-device",
        VERCEL_URL: "caller.vercel.app",
      })
    ).toEqual({
      builds: 1,
      status: 200,
      cacheControl: "private, no-store",
      body: "ok",
    });

    const logged = consoleEntries.join("\n");
    expect(logged.includes(pr75.settingsText)).toBe(false);
    expect(logged.includes(pr76.settingsText)).toBe(false);
    expect(logged.includes(decoded75.BETTER_AUTH_SECRETS)).toBe(false);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});

const serve = (
  prNumber: number,
  overrides: Parameters<typeof setup>[1] = {},
  extraEnv: Readonly<Record<string, string>> = {}
) => {
  const { frontend, input, env, settingsText } = setup(prNumber, overrides);
  const routes = previewServiceStartup({
    ...input,
    env: {
      ...env,
      [previewApplicationSettingsVariable]: settingsText,
      ...extraEnv,
    },
  });
  return {
    settingsText,
    frontend,
    ...HttpRouter.toWebHandler(routes, { disableLogger: true }),
  };
};

const invokeAgentToolsChallenge = async (
  frontend: ReturnType<typeof setup>["frontend"],
  source: Pick<ReturnType<typeof serve>, "handler">,
  destination: Pick<ReturnType<typeof serve>, "handler">
) => {
  const target = await Effect.runPromise(
    preparePreviewRpcTarget(frontend).pipe(
      Effect.provideService(PreviewProbeTransportService, ({ url, init }) =>
        source.handler(new Request(url, init))
      )
    )
  );
  const protocol = layerWorkspaceRpcProtocol({
    ...target,
    authorization: Effect.succeed(Redacted.make("synthetic")),
    invalidateAuthorization: () => Effect.void,
  }).pipe(Layer.provide(FetchHttpClient.layer));
  const send = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) =>
      destination.handler(new Request(input, init)),
    { preconnect: () => {} }
  );
  return Effect.runPromise(
    makeWorkspaceRpcClient().pipe(
      Effect.flatMap((client) =>
        client.forward({
          surface: "agent-tools",
          method: "POST",
          pathAndQuery: "/api/mcp",
          headers: [
            ["content-type", "application/json"],
            ["accept", "application/json, text/event-stream"],
          ],
          body: new TextEncoder().encode(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "list_my_reservations", arguments: {} },
            })
          ),
        })
      ),
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(protocol, layerCallerContextClient(rpcCaller))
      ),
      Effect.provideService(FetchHttpClient.Fetch, send),
      Effect.catch((error) => Effect.succeed(error))
    )
  );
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

test("the application auth graph binds exclusively to each verified deployment origin across same-head PRs and replacement origins", async () => {
  const left = serve(
    75,
    {},
    {
      WORKSPACE_PUBLIC_ORIGIN: "https://caller-left.invalid",
      IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: "caller-device",
      VERCEL_URL: "caller-left.vercel.app",
    }
  );
  const right = serve(
    76,
    {},
    { WORKSPACE_PUBLIC_ORIGIN: "https://caller-right.invalid" }
  );
  const replacement = serve(
    75,
    {
      deploymentId: "dpl_Synthetic75Replacement",
      commitSha: "b".repeat(40),
      deploymentHost: "workspace-synthetic-75-replacement.vercel.app",
      settingsText: left.settingsText,
    },
    { WORKSPACE_PUBLIC_ORIGIN: left.frontend.deploymentOrigin }
  );
  try {
    expect(left.settingsText).toBe(replacement.settingsText);
    expect(left.settingsText).not.toBe(right.settingsText);
    expect(left.frontend.expected.commitSha).toBe(
      right.frontend.expected.commitSha
    );
    expect(left.frontend.deploymentOrigin).not.toBe(
      replacement.frontend.deploymentOrigin
    );

    for (const [own, other] of [
      [left, right],
      [right, left],
      [replacement, left],
    ] as const) {
      const response = await invokeAgentToolsChallenge(own.frontend, own, own);
      expect(response).not.toBeInstanceOf(BackendUnavailable);
      if ("status" in response && "headers" in response) {
        expect(response.status).toBe(401);
        const challenge = response.headers.find(
          ([name]) => name.toLowerCase() === "www-authenticate"
        )?.[1];
        expect(challenge).toContain(
          `resource_metadata="${own.frontend.deploymentOrigin}/.well-known/oauth-protected-resource/api/mcp"`
        );
      } else {
        throw new Error("expected HTTP exchange response");
      }

      expect(await invokeAgentToolsChallenge(own.frontend, own, other)).toEqual(
        new BackendUnavailable({ reason: "http-status", status: 503 })
      );
    }

    // Unverified startup refuses health and never mounts the application graph.
    const broken = setup(75);
    let brokenBuilds = 0;
    const badServer = HttpRouter.toWebHandler(
      previewServiceStartup({
        ...broken.input,
        apiRoutes: (path) => {
          brokenBuilds += 1;
          return api(path);
        },
        env: {
          ...broken.env,
          [previewApplicationSettingsVariable]: broken.settingsText,
          WORKSPACE_PUBLIC_ORIGIN: broken.frontend.deploymentOrigin,
          WORKSPACE_PREVIEW_DEPLOYMENT_ID: "dpl_SyntheticMismatch",
        },
      }),
      { disableLogger: true }
    );
    try {
      expect(
        (await badServer.handler(new Request("https://worker.invalid/healthz")))
          .status
      ).toBe(503);
      expect(brokenBuilds).toBe(0);
    } finally {
      await badServer.dispose();
    }
  } finally {
    await Promise.all([left.dispose(), right.dispose(), replacement.dispose()]);
  }
});
