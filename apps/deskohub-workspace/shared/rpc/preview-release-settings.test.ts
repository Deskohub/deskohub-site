import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { PostHogFeatureFlagOverrides } from "@deskohub/analytics-posthog/feature-flags";
import { resolveFeatureFlagOverrides } from "@deskohub/workspace-backend/features/feature-flags/backend/feature-flag-overrides";
import {
  type PostHogFeatureFlagDefinitions,
  type PostHogFeatureFlagKey,
  postHogFeatureFlags,
} from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import {
  WebMcpCustomerUnauthorized,
  WebMcpPassesClosed,
} from "@deskohub/workspace-rpc/web-mcp";
import { Effect, Schema } from "effect";
import { postHogFeatureFlagOverrideEnvironmentSchema } from "@/features/feature-flags/feature-flag-overrides.schema";
import { recordNextCache } from "@/shared/testing/next-cache-recorder.test-utils";
import { previewFrontendBootstrap } from "./preview-frontend-bootstrap";
import { bootWorld, recordsFor } from "./preview-frontend-bootstrap.test-utils";
import {
  type PreviewFrontendStartup,
  previewFrontendStartup,
} from "./preview-frontend-startup";
import { previewCaller } from "./preview-frontend-startup.test-utils";
import { PreviewBackendUnavailable } from "./workspace-backend-preview.server";

type WebsitePostHogEnv = {
  VERCEL_ENV: "production" | "preview" | "development";
  POSTHOG_API_HOST: string | undefined;
  POSTHOG_API_KEY: string | undefined;
  POSTHOG_PROJECT_ID: string | undefined;
};
type WebsitePostHogRuntimeConfig = {
  featureFlagOverrides:
    | PostHogFeatureFlagOverrides<PostHogFeatureFlagDefinitions>
    | undefined;
};

const env: WebsitePostHogEnv = {
  VERCEL_ENV: "preview",
  POSTHOG_API_HOST: undefined,
  POSTHOG_API_KEY: undefined,
  POSTHOG_PROJECT_ID: undefined,
};
const postHogRuntimeConfig: WebsitePostHogRuntimeConfig = {
  featureFlagOverrides: undefined,
};

const loadPostHogFeatureFlagDefinitions = mock(() =>
  Effect.die(new Error("Unexpected PostHog management API read"))
);
const nextCache = recordNextCache();
const evaluateFlags = mock(() =>
  Effect.die(new Error("Unexpected PostHog SDK snapshot evaluation"))
);
const isEnabled = mock(() =>
  Effect.die(new Error("Unexpected PostHog SDK flag evaluation"))
);
const getCurrentFeatureFlagAudience = mock(() =>
  Effect.die(new Error("Unexpected request audience lookup"))
);
const headers = mock(() => {
  throw new Error("Unexpected headers() read during prerender");
});
const cookies = mock(() => {
  throw new Error("Unexpected cookies() read during prerender");
});
const connection = mock(() => {
  throw new Error("Unexpected connection() call during prerender");
});

const management = await import(
  "@deskohub/analytics-posthog/feature-flags/management"
);
const nextHeaders = await import("next/headers");
const nextServer = await import("next/server");

mock.module("@deskohub/analytics-posthog/feature-flags/management", () => ({
  ...management,
  loadPostHogFeatureFlagDefinitions,
}));
mock.module("@/env", () => ({ env }));
mock.module("@/shared/backend/config/posthog.config", () => ({
  postHogRuntimeConfig,
}));
mock.module("next/cache", () => nextCache.module);
mock.module("next/headers", () => ({ ...nextHeaders, headers, cookies }));
mock.module("next/server", () => ({ ...nextServer, connection }));
mock.module("@/features/feature-flags/backend/node", () => ({
  nodeFeatureFlags: { evaluateFlags, isEnabled },
}));
mock.module("@/features/feature-flags/backend/subject", () => ({
  getCurrentFeatureFlagAudience,
  workspaceReleaseSubject: {
    distinctId: "synthetic-release",
    sendFeatureFlagEvents: false,
  },
}));

const { classifyNextWorkspaceFeatureFlags, getWorkspaceFeatureFlagConstancy } =
  await import(
    "@/features/feature-flags/backend/feature-flag-evaluation-mode.server"
  );
const { loadGlobalRelease } = await import(
  "@/features/feature-flags/backend/global-release.server"
);
const { WorkspaceFeatureFlagService } = await import(
  "@/features/feature-flags/backend/workspace-feature-flag.service"
);
const { CoworkPassesReleaseGate } = await import(
  "@/features/passes/backend/cowork-passes-release-gate"
);
const { isCoworkPassesPageOpenAfterConnection } = await import(
  "@/features/passes/backend/cowork-passes-release-gate.server"
);
const { createPreviewReleaseSettings } = await import(
  new URL(
    "../../../deskohub-workspace-api/src/preview-release-settings.test-utils.ts",
    import.meta.url
  ).href
);
const { publishedApplication } = await import(
  new URL(
    "../../../deskohub-workspace-api/src/preview-application.test-utils.mjs",
    import.meta.url
  ).href
);
const { taskWorker, signTasks } = await import(
  new URL(
    "../../../deskohub-workspace-api/src/preview-task-worker.test-utils.mjs",
    import.meta.url
  ).href
);
const { publishedRecordVersion } = await import(
  new URL(
    "../../../../packages/workspace-infrastructure/src/preview/install-preview-binding.test-utils.mjs",
    import.meta.url
  ).href
);
const { migrationFixture } = await import(
  new URL(
    "../../../../packages/workspace-infrastructure/src/preview/verify-preview-migration.test-utils.mjs",
    import.meta.url
  ).href
);
const { drainServingPreview } = await import(
  new URL(
    "../../../../packages/workspace-infrastructure/src/preview/preview-change-handoff.test-utils.mjs",
    import.meta.url
  ).href
);
const { independentReopenings } = await import(
  new URL(
    "../../../../packages/workspace-infrastructure/src/preview/reopen-updated-preview.test-utils.mjs",
    import.meta.url
  ).href
);

const paid = "workspace-paid-fulfillment";
const cache = "workspace-cache-invalidation";

const callWebMcpPrepareQuote = async (
  active: Awaited<ReturnType<typeof publishedApplication>>,
  records: ReturnType<typeof recordsFor>,
  other?: Awaited<ReturnType<typeof publishedApplication>>
) => {
  const world = bootWorld(
    active.expected,
    records,
    active.expected.deploymentId,
    active.frontend
  );
  try {
    const send = (request: Request) => active.handler(request);
    world.provider.answer = send;
    return await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const session = yield* previewFrontendBootstrap(
            world.input,
            world.dependencies
          );
          const ownOutcome = yield* session
            .withClient(previewCaller, (client) =>
              client.webMcpPrepareQuote({ input: {} })
            )
            .pipe(Effect.flip);
          let crossOutcome: unknown;
          if (other) {
            world.provider.answer = async (request) =>
              request.method === "POST"
                ? other.handler(request)
                : send(request);
            crossOutcome = yield* session
              .withClient(previewCaller, (client) =>
                client.webMcpPrepareQuote({ input: {} })
              )
              .pipe(Effect.flip);
          }
          return { ownOutcome, crossOutcome };
        })
      )
    );
  } finally {
    await world.dispose();
  }
};

const decodeOverrideEnv = Schema.decodeUnknownSync(
  postHogFeatureFlagOverrideEnvironmentSchema
);

const expectNoExternalOrRequestReads = () => {
  expect(loadPostHogFeatureFlagDefinitions).not.toHaveBeenCalled();
  expect(evaluateFlags).not.toHaveBeenCalled();
  expect(isEnabled).not.toHaveBeenCalled();
  expect(getCurrentFeatureFlagAudience).not.toHaveBeenCalled();
  expect(headers).not.toHaveBeenCalled();
  expect(cookies).not.toHaveBeenCalled();
  expect(connection).not.toHaveBeenCalled();
};

const prerenderWebsiteRelease = async (websiteEnv: {
  readonly VERCEL_ENV: "preview";
  readonly POSTHOG_FEATURE_FLAG_OVERRIDES: string;
}) => {
  const validated = decodeOverrideEnv(websiteEnv);
  const resolved = resolveFeatureFlagOverrides(
    validated.POSTHOG_FEATURE_FLAG_OVERRIDES
  );
  env.VERCEL_ENV = validated.VERCEL_ENV;
  env.POSTHOG_API_HOST = undefined;
  env.POSTHOG_API_KEY = undefined;
  env.POSTHOG_PROJECT_ID = undefined;
  postHogRuntimeConfig.featureFlagOverrides = resolved;
  nextCache.clear();
  try {
    const classification = await classifyNextWorkspaceFeatureFlags();
    const constancies = Object.fromEntries(
      await Promise.all(
        postHogFeatureFlags.keys.map(async (key) => [
          key,
          await getWorkspaceFeatureFlagConstancy(key),
        ])
      )
    );
    const coworkGlobal = await loadGlobalRelease("cowork_passes");
    const officeGlobal = await loadGlobalRelease("office_page");
    const coworkGate = await Effect.runPromise(
      Effect.all({
        decision: CoworkPassesReleaseGate.decision,
        isOpen: CoworkPassesReleaseGate.isOpen,
        release: CoworkPassesReleaseGate.release.pipe(
          Effect.provide(WorkspaceFeatureFlagService.Default)
        ),
      }).pipe(Effect.provide(CoworkPassesReleaseGate.Live))
    );
    const coworkPageOpen = await isCoworkPassesPageOpenAfterConnection();
    return {
      classification,
      constancies,
      coworkGlobal,
      officeGlobal,
      coworkGate,
      coworkPageOpen,
      cacheCalls: [...nextCache.calls],
    };
  } finally {
    postHogRuntimeConfig.featureFlagOverrides = undefined;
  }
};

beforeEach(() => {
  env.VERCEL_ENV = "preview";
  env.POSTHOG_API_HOST = undefined;
  env.POSTHOG_API_KEY = undefined;
  env.POSTHOG_PROJECT_ID = undefined;
  postHogRuntimeConfig.featureFlagOverrides = undefined;
  nextCache.clear();
  loadPostHogFeatureFlagDefinitions.mockClear();
  evaluateFlags.mockClear();
  isEnabled.mockClear();
  getCurrentFeatureFlagAudience.mockClear();
  headers.mockClear();
  cookies.mockClear();
  connection.mockClear();
});

type Activation = Parameters<typeof publishedApplication>[3];
type ActiveWorker = Awaited<ReturnType<typeof taskWorker>>;

const releasePair = async (lifetime: AsyncDisposableStack) => {
  const { start, mock, suite, change } = migrationFixture();
  const signer = await signTasks();
  const first = await start(1);
  const second = await start(2);
  const before = mock.writes.length;
  const readInstallation = async (
    options: Parameters<typeof publishedApplication>[1]
  ) => ({
    options,
    version: await publishedRecordVersion(options),
  });
  const firstInstallation = await readInstallation(first.options);
  const secondInstallation = await readInstallation(second.options);

  const runHosts = async (
    { options, version }: Awaited<ReturnType<typeof readInstallation>>,
    activation: Activation
  ) => {
    const api = await publishedApplication(mock, options, version, activation);
    lifetime.defer(() => api.dispose());
    const worker = await taskWorker(
      mock,
      options,
      signer,
      activation === undefined ? undefined : previewFrontendStartup,
      version,
      activation
    );
    lifetime.defer(() => worker.dispose());
    return { api, worker };
  };
  return {
    initialRecords: recordsFor(
      firstInstallation.version.bytes,
      secondInstallation.version.bytes
    ),
    siblingRecord: secondInstallation.version.bytes,
    firstHosts: (activation: Activation) =>
      runHosts(firstInstallation, activation),
    secondHosts: (activation: Activation) =>
      runHosts(secondInstallation, activation),
    checkNoWrites: () => expect(mock.writes).toHaveLength(before),
    pushFirst: async () => {
      const drained = await drainServingPreview({
        ...(await change(first.run)),
        mock,
        suite,
      });
      const updated = (await independentReopenings("publishing", drained))();
      // A replacement reads the new runtime record, not the initial installation.
      return (activation: Activation) =>
        runHosts({ options: updated.options, version: undefined }, activation);
    },
  };
};

const verifyWorker = async (
  own: ActiveWorker,
  other: ActiveWorker,
  expectedOpen: boolean,
  stale?: ActiveWorker
) => {
  const frontend: PreviewFrontendStartup = own.frontend;
  const target = await Effect.runPromise(frontend.rpcTarget);
  const request = () =>
    new Request(target.url + target.path, {
      method: "POST",
      headers: target.requestHeaders,
    });
  expect((await other.api.handler(request())).status).toBe(503);
  expect((await own.api.handler(request())).status).toBe(204);
  const task = own.take(paid);
  if (stale) {
    expect(await stale.deliver(task)).toBe(404);
    expect(stale.deliveries).toEqual([]);
    expect(stale.coworkPasses).toEqual([]);
  }
  expect(await other.deliver(task)).toBe(503);
  expect(await other.deliver(task, { rewriteRoute: true })).toBe(401);
  expect(await own.deliver(task)).toBe(200);
  expect(own.coworkPasses).toEqual([{ topic: paid, open: expectedOpen }]);
  expect(own.deliveries).toEqual([
    { topic: paid, mode: "preview", payload: { orderId: own.orderId } },
  ]);
  const callback = own.take(cache);
  expect(await other.deliver(callback)).toBe(503);
  expect(await other.deliver(callback, { rewriteRoute: true })).toBe(401);
  expect(await own.deliver(callback)).toBe(204);
  expect(own.expired).toEqual(["tag:workspace-availability-reservations"]);
  expect(own.pending).toEqual([]);
};

describe("preview release settings", () => {
  test("builds one immutable complete boolean selection before simulated website prerender with no external reads", async () => {
    const draft: Partial<Record<PostHogFeatureFlagKey, boolean>> = {
      cowork_passes: true,
    };
    const enabled = createPreviewReleaseSettings(draft);
    draft.cowork_passes = false;
    draft.office_page = true;

    const closed = createPreviewReleaseSettings({ cowork_passes: false });

    expect(Object.isFrozen(enabled)).toBe(true);
    expect(Object.isFrozen(enabled.overrides)).toBe(true);
    expect(Object.isFrozen(enabled.websiteEnv)).toBe(true);
    expect(Object.keys(enabled.overrides)).toEqual([
      ...postHogFeatureFlags.keys,
    ]);
    expect(Object.keys(closed.overrides)).toEqual([
      ...postHogFeatureFlags.keys,
    ]);
    for (const key of postHogFeatureFlags.keys) {
      expect(enabled.overrides[key]).toBe(key === "cowork_passes");
      expect(closed.overrides[key]).toBe(false);
    }
    expect(enabled.websiteEnv.VERCEL_ENV).toBe("preview");
    expect(
      JSON.parse(enabled.websiteEnv.POSTHOG_FEATURE_FLAG_OVERRIDES)
    ).toEqual(enabled.overrides);
    expect(() =>
      decodeOverrideEnv({
        VERCEL_ENV: "production",
        POSTHOG_FEATURE_FLAG_OVERRIDES:
          enabled.websiteEnv.POSTHOG_FEATURE_FLAG_OVERRIDES,
      })
    ).toThrow();

    let getterReads = 0;
    const withGetter = Object.defineProperty({}, "cowork_passes", {
      enumerable: true,
      get: () => {
        getterReads += 1;
        return true;
      },
    });
    const proxied = new Proxy(
      { cowork_passes: true },
      {
        get: () => {
          getterReads += 1;
          return true;
        },
      }
    );
    for (const invalid of [
      { unknown_flag: true },
      { cowork_passes: "true" },
      withGetter,
      proxied,
      null,
      [],
    ]) {
      expect(() => createPreviewReleaseSettings(invalid)).toThrow();
    }
    expect(getterReads).toBe(0);
    expect(() => enabled.bindToRecord(new Uint8Array())).toThrow();
    expect(() =>
      enabled.bindToRecord(new TextEncoder().encode('{"not":"canonical"}'))
    ).toThrow();

    const openSite = await prerenderWebsiteRelease(enabled.websiteEnv);
    const closedSite = await prerenderWebsiteRelease(closed.websiteEnv);

    expect(openSite.classification).toEqual({
      classified: true,
      values: enabled.overrides,
    });
    expect(closedSite.classification).toEqual({
      classified: true,
      values: closed.overrides,
    });
    for (const key of postHogFeatureFlags.keys) {
      expect(openSite.constancies[key]).toEqual({
        kind: "constant",
        value: key === "cowork_passes",
      });
      expect(closedSite.constancies[key]).toEqual({
        kind: "constant",
        value: false,
      });
    }
    expect(openSite.coworkGlobal).toBe("on");
    expect(openSite.officeGlobal).toBe("off");
    expect(openSite.coworkGate).toEqual({
      decision: true,
      isOpen: true,
      release: "on",
    });
    expect(openSite.coworkPageOpen).toBe(true);
    expect(openSite.cacheCalls).toContainEqual({ cacheLife: "publicContent" });
    expect(openSite.cacheCalls).toContainEqual({ cacheLife: "minutes" });

    expect(closedSite.coworkGlobal).toBe("off");
    expect(closedSite.officeGlobal).toBe("off");
    expect(closedSite.coworkGate).toEqual({
      decision: false,
      isOpen: false,
      release: "off",
    });
    expect(closedSite.coworkPageOpen).toBe(false);
    expect(closedSite.cacheCalls).toContainEqual({
      cacheLife: "publicContent",
    });
    expect(closedSite.cacheCalls).toContainEqual({ cacheLife: "minutes" });

    expectNoExternalOrRequestReads();
  });

  test("two simultaneous same-commit previews apply opposite cowork_passes selections across website prerender, real API, and signed worker", async () => {
    const openRelease = createPreviewReleaseSettings({ cowork_passes: true });
    const closedRelease = createPreviewReleaseSettings({
      cowork_passes: false,
    });

    const openSite = await prerenderWebsiteRelease(openRelease.websiteEnv);
    const closedSite = await prerenderWebsiteRelease(closedRelease.websiteEnv);
    expect(openSite.coworkGlobal).toBe("on");
    expect(openSite.coworkGate.decision).toBe(true);
    expect(closedSite.coworkGlobal).toBe("off");
    expect(closedSite.coworkGate.decision).toBe(false);
    expectNoExternalOrRequestReads();

    await using lifetime = new AsyncDisposableStack();
    const pair = await releasePair(lifetime);
    const { api: openApi, worker: openWorker } = await pair.firstHosts({
      release: openRelease,
    });
    const { api: closedApi, worker: closedWorker } = await pair.secondHosts({
      release: closedRelease,
    });
    const { api: noProfileApi, worker: noProfileWorker } =
      await pair.firstHosts(undefined);
    expect(openApi.expected.commitSha).toBe(closedApi.expected.commitSha);
    expect(openApi.expected.deploymentId).not.toBe(
      closedApi.expected.deploymentId
    );
    expect(openWorker.generation).not.toBe(closedWorker.generation);

    const records = pair.initialRecords;
    const openApiResult = await callWebMcpPrepareQuote(
      openApi,
      records,
      closedApi
    );
    const closedApiResult = await callWebMcpPrepareQuote(
      closedApi,
      records,
      openApi
    );
    const noProfileResult = await callWebMcpPrepareQuote(noProfileApi, records);
    expect(openApiResult.ownOutcome).toEqual(new WebMcpCustomerUnauthorized());
    expect(openApiResult.crossOutcome).toEqual(
      new PreviewBackendUnavailable({ reason: "http-status", status: 503 })
    );
    expect(closedApiResult.ownOutcome).toEqual(new WebMcpPassesClosed());
    expect(closedApiResult.crossOutcome).toEqual(
      new PreviewBackendUnavailable({ reason: "http-status", status: 503 })
    );
    expect(noProfileResult.ownOutcome).toEqual(new WebMcpPassesClosed());

    await verifyWorker(openWorker, closedWorker, true);
    await verifyWorker(closedWorker, openWorker, false);

    const defaultTask = await noProfileWorker.publish("api", paid, {
      orderId: noProfileWorker.orderId,
    });
    expect(await noProfileWorker.deliver(defaultTask)).toBe(200);
    expect(noProfileWorker.coworkPasses).toEqual([
      { topic: paid, open: false },
    ]);
    pair.checkNoWrites();
  });

  test("updating one PR changes only its release gates, refuses its stale profile on API and worker, and leaves its sibling unaffected", async () => {
    const initialRelease = createPreviewReleaseSettings({
      cowork_passes: false,
    });
    const siblingRelease = createPreviewReleaseSettings({
      cowork_passes: false,
    });

    await using lifetime = new AsyncDisposableStack();
    const pair = await releasePair(lifetime);
    const { api: priorFirstApi, worker: priorFirstWorker } =
      await pair.firstHosts({ release: initialRelease });
    const { api: siblingApi, worker: siblingWorker } = await pair.secondHosts({
      release: siblingRelease,
    });
    const staleProfile = priorFirstApi.featureFlags;
    expect(staleProfile).toBeDefined();
    expect(staleProfile).toEqual(priorFirstWorker.featureFlags);

    const { initialRecords } = pair;
    expect(
      (await callWebMcpPrepareQuote(priorFirstApi, initialRecords)).ownOutcome
    ).toEqual(new WebMcpPassesClosed());
    expect(
      (await callWebMcpPrepareQuote(siblingApi, initialRecords)).ownOutcome
    ).toEqual(new WebMcpPassesClosed());

    const priorTask = await priorFirstWorker.publish("api", paid, {
      orderId: priorFirstWorker.orderId,
    });

    const updatedHosts = await pair.pushFirst();
    const updatedRelease = createPreviewReleaseSettings({
      cowork_passes: true,
    });

    const updatedSite = await prerenderWebsiteRelease(
      updatedRelease.websiteEnv
    );
    const siblingSite = await prerenderWebsiteRelease(
      siblingRelease.websiteEnv
    );
    expect(updatedSite.coworkGlobal).toBe("on");
    expect(updatedSite.coworkGate.decision).toBe(true);
    expect(siblingSite.coworkGlobal).toBe("off");
    expect(siblingSite.coworkGate.decision).toBe(false);
    expectNoExternalOrRequestReads();

    const { api: staleUpdatedApi, worker: staleUpdatedWorker } =
      await updatedHosts({ featureFlags: staleProfile });
    const { api: updatedFirstApi, worker: updatedFirstWorker } =
      await updatedHosts({ release: updatedRelease });
    expect(updatedFirstApi.expected.commitSha).not.toBe(
      priorFirstApi.expected.commitSha
    );
    expect(updatedFirstApi.expected.deploymentId).not.toBe(
      priorFirstApi.expected.deploymentId
    );
    expect(updatedFirstApi.featureFlags.binding).not.toBe(staleProfile.binding);

    const staleApiHealth = await staleUpdatedApi.handler(
      new Request("https://worker.invalid/healthz")
    );
    expect(staleApiHealth.status).toBe(503);
    expect(staleApiHealth.headers.get("cache-control")).toBe(
      "private, no-store"
    );
    expect(await staleApiHealth.text()).toBe("");

    expect(await staleUpdatedWorker.health()).toBe(503);
    expect(
      (
        await staleUpdatedWorker.api.handler(
          new Request("https://worker.invalid/healthz")
        )
      ).status
    ).toBe(503);

    const updatedRecords = recordsFor(
      updatedFirstApi.frontend.binding,
      pair.siblingRecord
    );
    expect(
      (await callWebMcpPrepareQuote(staleUpdatedApi, updatedRecords)).ownOutcome
    ).toBeInstanceOf(PreviewBackendUnavailable);

    const updatedApiResult = await callWebMcpPrepareQuote(
      updatedFirstApi,
      updatedRecords,
      siblingApi
    );
    expect(updatedApiResult.ownOutcome).toEqual(
      new WebMcpCustomerUnauthorized()
    );
    expect(updatedApiResult.crossOutcome).toEqual(
      new PreviewBackendUnavailable({ reason: "http-status", status: 503 })
    );

    const siblingApiResult = await callWebMcpPrepareQuote(
      siblingApi,
      updatedRecords,
      updatedFirstApi
    );
    expect(siblingApiResult.ownOutcome).toEqual(new WebMcpPassesClosed());
    expect(siblingApiResult.crossOutcome).toEqual(
      new PreviewBackendUnavailable({ reason: "http-status", status: 503 })
    );

    expect(await updatedFirstWorker.deliver(priorTask)).toBe(503);
    expect(updatedFirstWorker.deliveries).toEqual([]);
    expect(updatedFirstWorker.coworkPasses).toEqual([]);

    await verifyWorker(
      updatedFirstWorker,
      siblingWorker,
      true,
      staleUpdatedWorker
    );
    expect(await siblingWorker.health()).toBe(200);
    await verifyWorker(siblingWorker, updatedFirstWorker, false);
  });
});
