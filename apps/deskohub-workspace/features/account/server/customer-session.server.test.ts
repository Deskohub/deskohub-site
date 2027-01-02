import "@/shared/testing/workspace-test-env";

import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { DotyposService } from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import {
  AccountPageRpcHandlers,
  AccountRpcHandlers,
  CallerContextLive,
  RequireCustomerLive,
} from "@deskohub/workspace-backend";
import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import {
  databaseClient,
  databasePostgresLayer,
} from "@deskohub/workspace-backend/db/database-client";
import { WorkspaceDatabaseAdvisoryLock } from "@deskohub/workspace-backend/db/postgres-advisory-lock";
import { ContainerAccountReaders } from "@deskohub/workspace-backend/features/account/auth/container-auth";
import type { AuthoritySession } from "@deskohub/workspace-backend/features/account/auth/customer-account-session";
import { WorkspaceSessionAuthority } from "@deskohub/workspace-backend/features/account/auth/rpc-session";
import { ReviewAccounts } from "@deskohub/workspace-backend/features/review-accounts/backend/review-accounts.repository";
import { previewExternalProviders } from "@deskohub/workspace-backend/shared/preview-external-providers";
import {
  installedPreviewStatement,
  ordinaryHostStatement,
} from "@deskohub/workspace-backend/shared/preview-host-markers.test-utils";
import { StandaloneBackendHost } from "@deskohub/workspace-backend/standalone-backend-host";
import { previewApiRoutes } from "@deskohub/workspace-cloud-run/preview-api-routes";
import {
  backendRevisionHeader,
  previewGenerationHeader,
} from "@deskohub/workspace-cloud-run/preview-generation";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  AccountPageRpcs,
  AccountRpcs,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { APIError } from "better-auth";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import {
  Cause,
  ConfigProvider,
  Effect,
  Fiber,
  Layer,
  Logger,
  Predicate,
  Redacted,
} from "effect";
import { HttpRouter } from "effect/http";
import { RpcServer } from "effect/rpc";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { createElement } from "react";
import { prerender } from "react-dom/static";
import {
  originOf,
  syntheticDatabaseUrl,
} from "@/shared/rpc/preview-cache-receiver.test-utils";
import {
  bootWorld,
  recordsFor,
} from "@/shared/rpc/preview-frontend-bootstrap.test-utils";
import { withPreviewFrontendSession } from "@/shared/rpc/preview-frontend-request.server";
import {
  conflictingAmbientConfig,
  requestFixtures,
} from "@/shared/rpc/preview-frontend-request.test-utils";
import { own, sibling } from "@/shared/rpc/preview-frontend-session.test-utils";
import {
  apiEnv,
  bindingFor,
} from "@/shared/rpc/preview-frontend-startup.test-utils";
import { captureWorkspaceLogs } from "@/shared/testing/workspace-telemetry.test-utils";

const sessionCookie = "__Secure-better-auth.session_token=synthetic-session";
const otherSessionCookie = "__Secure-better-auth.session_token=other-session";
const noisyCookies = `${sessionCookie}; NEXT_LOCALE=cs-CZ; ph_synthetic_posthog=synthetic; __Host-workspace-marketing-pending=1`;

const verifiedUser = {
  id: "synthetic-account",
  email: testEmailAddress("customer-session"),
  emailVerified: true,
  name: "Synthetic Customer",
  createdAt: new Date(0),
  updatedAt: new Date(0),
  deletionRequestedAt: null,
};

let connectionCalls = 0;
let connectionError: Error | undefined;
const requestHeadersStore = new AsyncLocalStorage<() => Promise<Headers>>();
const reactRequestToken = new AsyncLocalStorage<object>();
let reactCacheRegistrations = 0;

// Bun loads the default client React build where `React.cache` is a pass-through.
// Model React Server's per-request cache so tests prove `isCustomerSignedIn`
// actually uses `cache(...)` and memoizes within a request without leaking across requests.
const reactModule = await import("react");
mock.module("react", () => ({
  ...reactModule,
  cache: <Args extends readonly unknown[], Result>(
    fn: (...args: Args) => Result
  ) => {
    reactCacheRegistrations += 1;
    const perRequest = new WeakMap<object, Result>();
    return (...args: Args): Result => {
      const token = reactRequestToken.getStore();
      if (!token || args.length > 0) return fn(...args);
      if (perRequest.has(token)) {
        const cached = perRequest.get(token);
        if (cached !== undefined) return cached;
      }
      const value = fn(...args);
      perRequest.set(token, value);
      return value;
    };
  },
}));

const nextServer = await import("next/server");
mock.module("next/server", () => ({
  ...nextServer,
  connection: async () => {
    connectionCalls += 1;
    if (connectionError) throw connectionError;
  },
}));

const nextHeaders = await import("next/headers");
mock.module("next/headers", () => ({
  ...nextHeaders,
  headers: () => {
    const read = requestHeadersStore.getStore();
    if (!read) {
      throw new Error("Missing test request headers");
    }
    return read();
  },
}));

let localGetSessionImpl: (input: {
  readonly headers: Headers;
}) => Promise<AuthoritySession> = async () => null;
const localGetSession = mock((input: { readonly headers: Headers }) =>
  localGetSessionImpl(input)
);

mock.module("@/features/account/server/auth.server", () => ({
  auth: {
    api: {
      getSession: localGetSession,
    },
  },
}));

// The backend an ordinary deployment serves itself, over each test's sessions.
let inProcessGetSession: (headers: Headers) => Promise<AuthoritySession> =
  async () => null;
const inProcessRequests = mock((request: Request) =>
  inProcessBackend.handler(request)
);
const startInProcessBackend = mock(async () => inProcessRequests);
mock.module("@/shared/rpc/in-process-workspace-backend.server", () => ({
  startInProcessWorkspaceBackend: startInProcessBackend,
}));

mock.module("@/features/mobile-distribution/install-bar", () => ({
  InstallBar: ({ locale, placement }: { locale: string; placement: string }) =>
    createElement("aside", { "data-offer": `${locale}-${placement}` }),
}));
const { SignedInInstallBar } = await import(
  "@/features/mobile-distribution/signed-in-install-bar"
);
const { readCustomerAgentSession } = await import(
  "@/features/account/components/customer-agent-session.server"
);
const { isCustomerSignedIn } = await import("./customer-session.server");
const { openBootSession, disposables } = requestFixtures();
const workspaceLogs = captureWorkspaceLogs();

const reportedReadFailures = (code = "account.session.signed-in.read") =>
  workspaceLogs
    .records()
    .filter((record) => JSON.stringify(record).includes(code));

const withRequestHeaders = <A>(
  headers: Headers | (() => Promise<Headers>),
  run: () => Promise<A>
) =>
  requestHeadersStore.run(
    Predicate.isFunction(headers) ? headers : async () => headers,
    run
  );

// A pool that never connects: neither session read should touch the accounts database.
const untouchedDatabase = Layer.merge(
  Layer.effect(
    WorkspaceDatabase,
    Effect.map(databaseClient, WorkspaceDatabase.make)
  ),
  Layer.effect(
    WorkspaceDatabaseAdvisoryLock,
    Effect.map(SqlClient.SqlClient, (client) =>
      WorkspaceDatabaseAdvisoryLock.make({ client, maxConnections: 1 })
    )
  )
).pipe(
  Layer.provide(
    databasePostgresLayer({
      connectionString: "postgres://synthetic@127.0.0.1:1/synthetic",
      maxConnections: 1,
      applicationName: "customer-session-server-test",
    })
  )
);

interface InstalledAccountApiOptions {
  readonly getSession: (headers: Headers) => Promise<AuthoritySession>;
  readonly review?: boolean;
  readonly reviewFails?: boolean;
}

/** The account handlers over the sessions a test's sign-in authority answers. */
const accountHandlers = (options: InstalledAccountApiOptions) =>
  Layer.mergeAll(
    AccountRpcHandlers,
    RequireCustomerLive,
    AccountPageRpcHandlers,
    CallerContextLive,
    WorkspaceRpcSerialization,
    Logger.layer([])
  ).pipe(
    Layer.provide(StandaloneBackendHost),
    Layer.provide(
      Layer.mergeAll(
        untouchedDatabase,
        Layer.succeed(WorkspaceSessionAuthority, {
          getSession: ({ headers }) => options.getSession(headers),
        }),
        Layer.mock(ReviewAccounts)({
          isReviewAccount: () =>
            options.reviewFails
              ? Effect.fail(
                  new EffectDrizzleQueryError({
                    query: "select 1",
                    params: [],
                    cause: Cause.fail(
                      new Error("Synthetic review lookup failure")
                    ),
                  })
                )
              : Effect.succeed(options.review ?? false),
        }),
        Layer.succeed(ContainerAccountReaders, null)
      )
    )
  );

const accountRpcRoutes = (path: "/rpc" | "/rpc/preview") =>
  RpcServer.layerHttp({
    group: AccountRpcs.merge(AccountPageRpcs),
    path,
    protocol: "http",
    disableFatalDefects: true,
  });

const inProcessBackend = HttpRouter.toWebHandler(
  accountRpcRoutes("/rpc").pipe(
    Layer.provide(
      accountHandlers({
        getSession: (headers) => inProcessGetSession(headers),
      }).pipe(Layer.provide(ordinaryHostStatement))
    )
  ),
  { disableLogger: true }
);
afterAll(() => inProcessBackend.dispose());

const serveInstalledAccountApi = (
  expected: PreviewProofTarget,
  options: InstalledAccountApiOptions
) => {
  const forwardedCookies: Array<string | null> = [];
  const rawResponses: string[] = [];
  const env = apiEnv(expected);
  const handlersLayer = accountHandlers({
    ...options,
    getSession: async (headers) => {
      forwardedCookies.push(headers.get("cookie"));
      return await options.getSession(headers);
    },
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        installedPreviewStatement(bindingFor(expected)),
        previewExternalProviders({
          binding: bindingFor(expected),
          role: "api",
          dotypos: Layer.mock(DotyposService)({}),
        }),
        ConfigProvider.layer(
          ConfigProvider.fromEnvRecord({
            ...env,
            DATABASE_URL: syntheticDatabaseUrl,
          })
        )
      )
    )
  );
  const routes = previewApiRoutes(
    {
      expected,
      env,
      databaseUrl: Redacted.make(syntheticDatabaseUrl),
    },
    (path) => accountRpcRoutes(path).pipe(Layer.provide(handlersLayer))
  );
  const server = HttpRouter.toWebHandler(routes, { disableLogger: true });
  disposables.push(() => server.dispose());
  return {
    forwardedCookies,
    rawResponses,
    answer: async (request: Request) => {
      const response = await server.handler(request);
      if (request.method === "POST") {
        const clone = response.clone();
        rawResponses.push(await clone.text());
      }
      return response;
    },
  };
};

const openInstalledAccountPreview = async (
  target: PreviewProofTarget,
  options: InstalledAccountApiOptions
) => {
  const records = recordsFor(bindingFor(own), bindingFor(sibling));
  const world = bootWorld(target, records);
  const accountApi = serveInstalledAccountApi(target, options);
  world.provider.answer = accountApi.answer;
  const { session, close } = await openBootSession(
    world,
    world.dependencies,
    conflictingAmbientConfig
  );
  return {
    world,
    accountApi,
    session,
    close,
    origin: originOf(target),
  };
};

afterEach(() => {
  connectionCalls = 0;
  connectionError = undefined;
  localGetSession.mockClear();
  localGetSessionImpl = async () => null;
  inProcessGetSession = async () => null;
  startInProcessBackend.mockClear();
  workspaceLogs.reset();
});

test("asks the backend an ordinary deployment serves itself, forwarding only the session cookie", async () => {
  const forwarded: Array<string | null> = [];
  const signedInAs = async (user: typeof verifiedUser | null) => {
    inProcessGetSession = async (headers) => {
      forwarded.push(headers.get("cookie"));
      return user && { user };
    };
    return await withRequestHeaders(new Headers({ cookie: noisyCookies }), () =>
      isCustomerSignedIn()
    );
  };

  expect(await signedInAs(verifiedUser)).toBe(true);
  const pendingDeletion = { deletionRequestedAt: new Date(0) };
  expect(
    await signedInAs(Object.assign({}, verifiedUser, pendingDeletion))
  ).toBe(true);
  expect(await signedInAs({ ...verifiedUser, emailVerified: false })).toBe(
    false
  );
  expect(await signedInAs(null)).toBe(false);
  expect(forwarded).toEqual(Array(4).fill(sessionCookie));
  expect(localGetSession).not.toHaveBeenCalled();
});

test("doesn't ask the backend about a visitor without a session cookie", async () => {
  await expect(
    withRequestHeaders(new Headers({ cookie: "NEXT_LOCALE=cs-CZ" }), () =>
      isCustomerSignedIn()
    )
  ).resolves.toBe(false);
  expect(startInProcessBackend).not.toHaveBeenCalled();
  expect(reportedReadFailures()).toEqual([]);
});

test("reads a visitor as signed out when the backend can't tell", async () => {
  inProcessGetSession = async () => {
    throw new Error("Synthetic authority failure");
  };
  const signedIn = () =>
    withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
      isCustomerSignedIn()
    );
  await expect(signedIn()).resolves.toBe(false);

  startInProcessBackend.mockRejectedValueOnce(
    new Error("Synthetic startup failure")
  );
  await expect(signedIn()).resolves.toBe(false);
  expect(reportedReadFailures()).toHaveLength(1);
  expect(localGetSession).not.toHaveBeenCalled();
});

test("gives a stalled backend three seconds, not counting its start", async () => {
  const asked = Promise.withResolvers<void>();
  inProcessGetSession = () => {
    asked.resolve();
    return new Promise(() => {});
  };
  const starting = Promise.withResolvers<void>();
  const start = Promise.withResolvers<void>();
  startInProcessBackend.mockImplementationOnce(async () => {
    starting.resolve();
    await start.promise;
    return inProcessRequests;
  });
  const runtime = await import("@/shared/backend/workspace-effect");
  const run = runtime.runWorkspaceEffect;
  const timed = spyOn(runtime, "runWorkspaceEffect").mockImplementationOnce(
    (operation, options) =>
      <A, E>(effect: Effect.Effect<A, E>) =>
        run(
          operation,
          options
        )(
          Effect.gen(function* () {
            const pending = yield* Effect.forkChild(effect);
            yield* Effect.promise(() => starting.promise);
            yield* TestClock.adjust("10 seconds");
            start.resolve();
            yield* Effect.promise(() => asked.promise);
            yield* TestClock.adjust("2999 millis");
            expect(pending.pollUnsafe()).toBeUndefined();
            yield* TestClock.adjust("1 millis");
            return yield* Fiber.join(pending);
          }).pipe(Effect.provide(TestClock.layer()))
        )
  );

  const signedIn = await withRequestHeaders(
    new Headers({ cookie: sessionCookie }),
    () => isCustomerSignedIn()
  ).finally(() => timed.mockRestore());

  expect(signedIn).toBe(false);
  expect(reportedReadFailures()).toHaveLength(1);
});

test("never serves the backend itself in production, where a missing origin reads as signed out", async () => {
  const runtime = await import("@/shared/backend/workspace-effect");
  const run = runtime.runWorkspaceEffect;
  const inProduction = spyOn(
    runtime,
    "runWorkspaceEffect"
  ).mockImplementationOnce(
    (operation, options) =>
      <A, E>(effect: Effect.Effect<A, E>) =>
        run(
          operation,
          options
        )(
          effect.pipe(
            Effect.provide(
              ConfigProvider.layer(
                ConfigProvider.fromEnvRecord({ VERCEL_ENV: "production" })
              )
            )
          )
        )
  );
  await expect(
    withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
      isCustomerSignedIn()
    ).finally(() => inProduction.mockRestore())
  ).resolves.toBe(false);
  expect(startInProcessBackend).not.toHaveBeenCalled();
  expect(localGetSession).not.toHaveBeenCalled();
  expect(reportedReadFailures()).toHaveLength(1);
});

test("propagates connection() control flow errors without swallowing them", async () => {
  const bailout = new Error("Synthetic prerender bailout");
  connectionError = bailout;
  await expect(
    withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
      isCustomerSignedIn()
    )
  ).rejects.toBe(bailout);
  expect(localGetSession).not.toHaveBeenCalled();
});

test("asks the installed preview API for signed-in boolean, forwarding only the session cookie without local reads or PII", async () => {
  // Local authority disagrees (anonymous) while installed API has a verified user.
  localGetSessionImpl = async () => null;
  const preview = await openInstalledAccountPreview(own, {
    getSession: async (headers) =>
      headers.get("cookie") === sessionCookie ? { user: verifiedUser } : null,
  });

  const signedIn = await withPreviewFrontendSession(
    preview.session,
    new Request(`${preview.origin}/en-US/account`),
    () =>
      withRequestHeaders(new Headers({ cookie: noisyCookies }), () =>
        isCustomerSignedIn()
      )
  );

  expect(signedIn).toBe(true);
  expect(connectionCalls).toBe(1);
  expect(localGetSession).not.toHaveBeenCalled();
  expect(preview.accountApi.forwardedCookies).toEqual([sessionCookie]);
  expect(preview.world.envelopes.map(({ method }) => method)).toEqual([
    "GET",
    "POST",
  ]);
  expect(
    preview.world.envelopes.every(
      (e) => e.bound && e.authorized && e.privateRequest
    )
  ).toBe(true);
  expect(preview.accountApi.rawResponses).toHaveLength(1);
  const [wireBody] = preview.accountApi.rawResponses;
  expect(wireBody).not.toContain(verifiedUser.email);
  expect(wireBody).not.toContain(verifiedUser.id);
  expect(wireBody).not.toContain(verifiedUser.name);
});

test("isolates sign-in identity across two installed preview deployments", async () => {
  localGetSessionImpl = async () => ({ user: verifiedUser });
  const ownPreview = await openInstalledAccountPreview(own, {
    getSession: async (headers) =>
      headers.get("cookie") === sessionCookie ? { user: verifiedUser } : null,
  });
  const siblingPreview = await openInstalledAccountPreview(sibling, {
    getSession: async (headers) =>
      headers.get("cookie") === otherSessionCookie
        ? { user: verifiedUser }
        : null,
  });

  const [ownSignedIn, siblingSignedIn] = await Promise.all([
    withPreviewFrontendSession(
      ownPreview.session,
      new Request(`${ownPreview.origin}/cs-CZ`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          isCustomerSignedIn()
        )
    ),
    withPreviewFrontendSession(
      siblingPreview.session,
      new Request(`${siblingPreview.origin}/cs-CZ`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          isCustomerSignedIn()
        )
    ),
  ]);

  expect(ownSignedIn).toBe(true);
  expect(siblingSignedIn).toBe(false);
  expect(localGetSession).not.toHaveBeenCalled();
});

test("preserves pending deletion, review, unverified, denied, and stale semantics on installed preview without falling back locally", async () => {
  // Local authority always reports signed in so any fallback would flip false -> true.
  localGetSessionImpl = async () => ({ user: verifiedUser });

  const deletionPreview = await openInstalledAccountPreview(own, {
    getSession: async () => ({
      user: { ...verifiedUser, deletionRequestedAt: new Date(0) },
    }),
  });
  await expect(
    withPreviewFrontendSession(
      deletionPreview.session,
      new Request(`${deletionPreview.origin}/cs-CZ/account`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          isCustomerSignedIn()
        )
    )
  ).resolves.toBe(true);

  const reviewPreview = await openInstalledAccountPreview(own, {
    getSession: async () => ({ user: verifiedUser }),
    review: true,
  });
  await expect(
    withPreviewFrontendSession(
      reviewPreview.session,
      new Request(`${reviewPreview.origin}/cs-CZ/account`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          isCustomerSignedIn()
        )
    )
  ).resolves.toBe(true);

  const unverifiedPreview = await openInstalledAccountPreview(own, {
    getSession: async () => ({
      user: { ...verifiedUser, emailVerified: false },
    }),
  });
  await expect(
    withPreviewFrontendSession(
      unverifiedPreview.session,
      new Request(`${unverifiedPreview.origin}/cs-CZ/account`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          isCustomerSignedIn()
        )
    )
  ).resolves.toBe(false);

  const stalePreview = await openInstalledAccountPreview(own, {
    getSession: async () => null,
  });
  await expect(
    withPreviewFrontendSession(
      stalePreview.session,
      new Request(`${stalePreview.origin}/cs-CZ/account`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          isCustomerSignedIn()
        )
    )
  ).resolves.toBe(false);

  const deniedSessionPreview = await openInstalledAccountPreview(own, {
    getSession: async () => {
      throw new APIError("FORBIDDEN", { code: "DENIED" });
    },
  });
  await expect(
    withPreviewFrontendSession(
      deniedSessionPreview.session,
      new Request(`${deniedSessionPreview.origin}/cs-CZ/account`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          isCustomerSignedIn()
        )
    )
  ).resolves.toBe(false);

  expect(localGetSession).not.toHaveBeenCalled();
});

test("treats guests without a session cookie as signed out under installed preview without calling the API or local auth", async () => {
  localGetSessionImpl = async () => ({ user: verifiedUser });
  const preview = await openInstalledAccountPreview(own, {
    getSession: async () => ({ user: verifiedUser }),
  });

  for (const cookieHeader of ["", "guest=synthetic; NEXT_LOCALE=cs-CZ"]) {
    const signedIn = await withPreviewFrontendSession(
      preview.session,
      new Request(`${preview.origin}/cs-CZ`),
      () =>
        withRequestHeaders(
          cookieHeader ? new Headers({ cookie: cookieHeader }) : new Headers(),
          () => isCustomerSignedIn()
        )
    );
    expect(signedIn).toBe(false);
  }

  expect(connectionCalls).toBe(2);
  expect(preview.world.envelopes).toEqual([]);
  expect(localGetSession).not.toHaveBeenCalled();
});

test("fails closed as signed out with no local fallback on closed, escaped, denied, stale-revision, unsupported, failing, or missing-header installed preview calls", async () => {
  localGetSessionImpl = async () => ({ user: verifiedUser });

  // 1. Mid-closed installed session
  const midClosed = await openInstalledAccountPreview(own, {
    getSession: async () => ({ user: verifiedUser }),
  });
  await withPreviewFrontendSession(
    midClosed.session,
    new Request(`${midClosed.origin}/cs-CZ`),
    async () => {
      await midClosed.close();
      await expect(
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          isCustomerSignedIn()
        )
      ).resolves.toBe(false);
    }
  );
  expect(midClosed.world.envelopes).toEqual([]);

  // 2. Escaped callback after scope closes
  const escaped = await openInstalledAccountPreview(own, {
    getSession: async () => ({ user: verifiedUser }),
  });
  let runAfterScope: (() => Promise<boolean>) | undefined;
  await withPreviewFrontendSession(
    escaped.session,
    new Request(`${escaped.origin}/cs-CZ`),
    async () => {
      const gate = Promise.withResolvers<void>();
      const pending = gate.promise.then(() =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          isCustomerSignedIn()
        )
      );
      runAfterScope = () => {
        gate.resolve();
        return pending;
      };
    }
  );
  expect(await runAfterScope?.()).toBe(false);
  expect(escaped.world.envelopes).toEqual([]);

  // 3. Denied identity provider
  const deniedProvider = await openInstalledAccountPreview(own, {
    getSession: async () => ({ user: verifiedUser }),
  });
  deniedProvider.world.provider.enabled = false;
  await expect(
    withPreviewFrontendSession(
      deniedProvider.session,
      new Request(`${deniedProvider.origin}/cs-CZ`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          isCustomerSignedIn()
        )
    )
  ).resolves.toBe(false);

  // 4. Stale / mismatched revision header on RPC response
  const staleRevision = await openInstalledAccountPreview(own, {
    getSession: async () => ({ user: verifiedUser }),
  });
  const realAnswer = staleRevision.world.provider.answer;
  staleRevision.world.provider.answer = async (request) => {
    const response = await realAnswer(request);
    if (request.method !== "POST") return response;
    const tampered = new Headers(response.headers);
    tampered.set(backendRevisionHeader, "0".repeat(40));
    tampered.set(
      previewGenerationHeader,
      response.headers.get(previewGenerationHeader) ?? ""
    );
    return new Response(response.body, {
      status: response.status,
      headers: tampered,
    });
  };
  await expect(
    withPreviewFrontendSession(
      staleRevision.session,
      new Request(`${staleRevision.origin}/cs-CZ`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          isCustomerSignedIn()
        )
    )
  ).resolves.toBe(false);

  // 5. Missing / unsupported RPC method on installed API (only serves EmailPreferencesRpcs)
  const records = recordsFor(bindingFor(own));
  const unsupportedWorld = bootWorld(own, records);
  const { session: unsupportedSession } = await openBootSession(
    unsupportedWorld,
    unsupportedWorld.dependencies,
    conflictingAmbientConfig
  );
  await expect(
    withPreviewFrontendSession(
      unsupportedSession,
      new Request(`${originOf(own)}/cs-CZ`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          isCustomerSignedIn()
        )
    )
  ).resolves.toBe(false);

  // 6. HTTP 500 from installed API
  const failingApi = await openInstalledAccountPreview(own, {
    getSession: async () => ({ user: verifiedUser }),
  });
  const baseAnswer = failingApi.world.provider.answer;
  failingApi.world.provider.answer = (request) =>
    request.method === "POST"
      ? Promise.resolve(new Response("boom", { status: 500 }))
      : baseAnswer(request);
  await expect(
    withPreviewFrontendSession(
      failingApi.session,
      new Request(`${failingApi.origin}/cs-CZ`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          isCustomerSignedIn()
        )
    )
  ).resolves.toBe(false);

  // 7. Request headers unavailable inside installed preview
  const missingHeaders = await openInstalledAccountPreview(own, {
    getSession: async () => ({ user: verifiedUser }),
  });
  await expect(
    withPreviewFrontendSession(
      missingHeaders.session,
      new Request(`${missingHeaders.origin}/cs-CZ`),
      () =>
        withRequestHeaders(
          () => Promise.reject(new Error("Synthetic missing headers")),
          () => isCustomerSignedIn()
        )
    )
  ).resolves.toBe(false);

  expect(localGetSession).not.toHaveBeenCalled();
  expect(reportedReadFailures().length).toBeGreaterThanOrEqual(7);
  expect(JSON.stringify(reportedReadFailures())).not.toContain(sessionCookie);
  expect(JSON.stringify(reportedReadFailures())).not.toContain(
    verifiedUser.email
  );
});

test("times out a stalled installed preview API at its deadline and answers signed out without local fallback", async () => {
  localGetSessionImpl = async () => ({ user: verifiedUser });
  const stalled = await openInstalledAccountPreview(own, {
    getSession: async () => ({ user: verifiedUser }),
  });
  const posted = Promise.withResolvers<void>();
  const baseAnswer = stalled.world.provider.answer;
  stalled.world.provider.answer = (request) => {
    if (request.method !== "POST") return baseAnswer(request);
    posted.resolve();
    return new Promise<Response>(() => {});
  };

  // Keep the real page runner. Advance only this request's clock and only
  // once the authenticated call has reached the stalled API.
  const runtime = await import("@/shared/backend/workspace-effect");
  const run = runtime.runWorkspaceEffect;
  const timed = spyOn(runtime, "runWorkspaceEffect").mockImplementationOnce(
    (operation, options) =>
      <A, E>(effect: Effect.Effect<A, E>) =>
        run(
          operation,
          options
        )(
          Effect.gen(function* () {
            const pending = yield* Effect.forkChild(effect);
            yield* Effect.promise(() => posted.promise);
            yield* TestClock.adjust("2999 millis");
            expect(pending.pollUnsafe()).toBeUndefined();
            yield* TestClock.adjust("1 millis");
            return yield* Fiber.join(pending);
          }).pipe(Effect.provide(TestClock.layer()))
        )
  );

  workspaceLogs.reset();
  const signedIn = await withPreviewFrontendSession(
    stalled.session,
    new Request(`${stalled.origin}/cs-CZ`),
    () =>
      withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
        isCustomerSignedIn()
      )
  ).finally(() => timed.mockRestore());

  expect(signedIn).toBe(false);
  expect(localGetSession).not.toHaveBeenCalled();
  expect(reportedReadFailures()).toHaveLength(1);
}, 10_000);

test("memoizes isCustomerSignedIn per React request across header, install bar, and account layout", async () => {
  localGetSessionImpl = async () => null;
  let signedInNow = true;
  const preview = await openInstalledAccountPreview(own, {
    getSession: async () => (signedInNow ? { user: verifiedUser } : null),
  });

  async function HeaderProbe() {
    const signedIn = await isCustomerSignedIn();
    return createElement("div", { "data-header": String(signedIn) });
  }
  async function LayoutProbe() {
    const signedIn = await isCustomerSignedIn();
    return createElement("div", { "data-layout": String(signedIn) });
  }
  function PageProbe() {
    return createElement(
      "main",
      null,
      createElement(HeaderProbe),
      createElement(LayoutProbe),
      createElement(SignedInInstallBar, { locale: "en-US", placement: "page" })
    );
  }

  const renderOnce = () =>
    reactRequestToken.run({}, () =>
      withPreviewFrontendSession(
        preview.session,
        new Request(`${preview.origin}/en-US/account`),
        () =>
          withRequestHeaders(
            new Headers({ cookie: sessionCookie }),
            async () => {
              const { prelude } = await prerender(createElement(PageProbe));
              return new Response(prelude).text();
            }
          )
      )
    );

  expect(reactCacheRegistrations).toBeGreaterThanOrEqual(1);
  const firstHtml = await renderOnce();
  expect(firstHtml).toContain('data-header="true"');
  expect(firstHtml).toContain('data-offer="en-US-page"');
  expect(firstHtml).toContain('data-layout="true"');
  expect(preview.accountApi.forwardedCookies).toHaveLength(1);
  expect(localGetSession).not.toHaveBeenCalled();

  signedInNow = false;
  const secondHtml = await renderOnce();
  expect(secondHtml).toContain('data-header="false"');
  expect(secondHtml).not.toContain("data-offer=");
  expect(secondHtml).toContain('data-layout="false"');
  expect(preview.accountApi.forwardedCookies).toHaveLength(2);
  expect(localGetSession).not.toHaveBeenCalled();
});

test("uses local customer authentication for assistant sessions outside previews", async () => {
  localGetSessionImpl = async () => ({ user: verifiedUser });
  await expect(
    withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
      readCustomerAgentSession("account.agent-connect")
    )
  ).resolves.toBe("signed-in");
  expect(localGetSession).toHaveBeenCalledTimes(1);

  localGetSessionImpl = async () => ({
    user: { ...verifiedUser, deletionRequestedAt: new Date(0) },
  });
  await expect(
    withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
      readCustomerAgentSession("account.agent-consent")
    )
  ).resolves.toBe("deletion-pending");

  localGetSessionImpl = async () => ({
    user: { ...verifiedUser, emailVerified: false },
  });
  await expect(
    withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
      readCustomerAgentSession("account.agent-connect")
    )
  ).resolves.toBe("signed-out");

  localGetSessionImpl = async () => null;
  await expect(
    withRequestHeaders(new Headers(), () =>
      readCustomerAgentSession("account.agent-connect")
    )
  ).resolves.toBe("signed-out");

  localGetSessionImpl = async () => {
    throw new Error("Local authority failed");
  };
  await expect(
    withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
      readCustomerAgentSession("account.agent-connect")
    )
  ).resolves.toBe("unavailable");
  expect(
    reportedReadFailures("customer_agent_session_unavailable")
  ).toHaveLength(1);
});

test("asks the installed preview API for signed-in state, forwarding only the session cookie without local reads or PII", async () => {
  // Local authority disagrees (anonymous) while installed API has a verified user.
  localGetSessionImpl = async () => null;
  const preview = await openInstalledAccountPreview(own, {
    getSession: async (headers) =>
      headers.get("cookie") === sessionCookie ? { user: verifiedUser } : null,
  });

  const state = await withPreviewFrontendSession(
    preview.session,
    new Request(`${preview.origin}/en-US/auth/connect`),
    () =>
      withRequestHeaders(new Headers({ cookie: noisyCookies }), () =>
        readCustomerAgentSession("account.agent-connect")
      )
  );

  expect(state).toBe("signed-in");
  expect(localGetSession).not.toHaveBeenCalled();
  expect(preview.accountApi.forwardedCookies).toEqual([sessionCookie]);
  expect(preview.world.envelopes.map(({ method }) => method)).toEqual([
    "GET",
    "POST",
  ]);
  expect(
    preview.world.envelopes.every(
      (e) => e.bound && e.authorized && e.privateRequest
    )
  ).toBe(true);
  expect(preview.accountApi.rawResponses).toHaveLength(1);
  const [wireBody] = preview.accountApi.rawResponses;
  expect(wireBody).not.toContain(verifiedUser.email);
  expect(wireBody).not.toContain(verifiedUser.id);
  expect(wireBody).not.toContain(verifiedUser.name);
});

test("isolates agent session state across two installed preview deployments", async () => {
  localGetSessionImpl = async () => ({ user: verifiedUser });
  const ownPreview = await openInstalledAccountPreview(own, {
    getSession: async (headers) =>
      headers.get("cookie") === sessionCookie
        ? { user: { ...verifiedUser, deletionRequestedAt: new Date(0) } }
        : null,
  });
  const siblingPreview = await openInstalledAccountPreview(sibling, {
    getSession: async (headers) =>
      headers.get("cookie") === otherSessionCookie
        ? { user: verifiedUser }
        : null,
  });

  const [ownState, siblingState] = await Promise.all([
    withPreviewFrontendSession(
      ownPreview.session,
      new Request(`${ownPreview.origin}/cs-CZ/auth/connect`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          readCustomerAgentSession("account.agent-connect")
        )
    ),
    withPreviewFrontendSession(
      siblingPreview.session,
      new Request(`${siblingPreview.origin}/cs-CZ/auth/consent`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          readCustomerAgentSession("account.agent-consent")
        )
    ),
  ]);

  expect(ownState).toBe("deletion-pending");
  expect(siblingState).toBe("signed-out");
  expect(localGetSession).not.toHaveBeenCalled();
});

test("preserves deletion-pending, review, unverified, and stale semantics on installed preview without falling back locally", async () => {
  // Local authority always reports signed in so any fallback would mask preview state.
  localGetSessionImpl = async () => ({ user: verifiedUser });

  const deletionPreview = await openInstalledAccountPreview(own, {
    getSession: async () => ({
      user: { ...verifiedUser, deletionRequestedAt: new Date(0) },
    }),
  });
  await expect(
    withPreviewFrontendSession(
      deletionPreview.session,
      new Request(`${deletionPreview.origin}/cs-CZ/auth/connect`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          readCustomerAgentSession("account.agent-connect")
        )
    )
  ).resolves.toBe("deletion-pending");

  const reviewPreview = await openInstalledAccountPreview(own, {
    getSession: async () => ({ user: verifiedUser }),
    review: true,
  });
  await expect(
    withPreviewFrontendSession(
      reviewPreview.session,
      new Request(`${reviewPreview.origin}/cs-CZ/auth/consent`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          readCustomerAgentSession("account.agent-consent")
        )
    )
  ).resolves.toBe("signed-in");

  const unverifiedPreview = await openInstalledAccountPreview(own, {
    getSession: async () => ({
      user: { ...verifiedUser, emailVerified: false },
    }),
  });
  await expect(
    withPreviewFrontendSession(
      unverifiedPreview.session,
      new Request(`${unverifiedPreview.origin}/cs-CZ/auth/connect`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          readCustomerAgentSession("account.agent-connect")
        )
    )
  ).resolves.toBe("signed-out");

  const stalePreview = await openInstalledAccountPreview(own, {
    getSession: async () => null,
  });
  await expect(
    withPreviewFrontendSession(
      stalePreview.session,
      new Request(`${stalePreview.origin}/cs-CZ/auth/consent`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          readCustomerAgentSession("account.agent-consent")
        )
    )
  ).resolves.toBe("signed-out");

  expect(localGetSession).not.toHaveBeenCalled();
  expect(reportedReadFailures("customer_agent_session_unavailable")).toEqual(
    []
  );
});

test("treats guests without a session cookie as signed out under installed preview without calling the API or local auth", async () => {
  localGetSessionImpl = async () => ({ user: verifiedUser });
  const preview = await openInstalledAccountPreview(own, {
    getSession: async () => ({ user: verifiedUser }),
  });

  for (const cookieHeader of ["", "guest=synthetic; NEXT_LOCALE=cs-CZ"]) {
    const state = await withPreviewFrontendSession(
      preview.session,
      new Request(`${preview.origin}/cs-CZ/auth/connect`),
      () =>
        withRequestHeaders(
          cookieHeader ? new Headers({ cookie: cookieHeader }) : new Headers(),
          () => readCustomerAgentSession("account.agent-connect")
        )
    );
    expect(state).toBe("signed-out");
  }

  expect(preview.world.envelopes).toEqual([]);
  expect(localGetSession).not.toHaveBeenCalled();
  expect(reportedReadFailures("customer_agent_session_unavailable")).toEqual(
    []
  );
});

test("fails closed as unavailable with no local fallback on API errors, inactive scopes, stale revisions, unsupported methods, or missing headers", async () => {
  localGetSessionImpl = async () => ({ user: verifiedUser });

  // 1. Throwing session authority on installed API
  const throwingSession = await openInstalledAccountPreview(own, {
    getSession: async () => {
      throw new Error("Synthetic session read failure");
    },
  });
  await expect(
    withPreviewFrontendSession(
      throwingSession.session,
      new Request(`${throwingSession.origin}/cs-CZ/auth/connect`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          readCustomerAgentSession("account.agent-connect")
        )
    )
  ).resolves.toBe("unavailable");

  // 2. Denied Better Auth APIError on installed API
  const deniedSession = await openInstalledAccountPreview(own, {
    getSession: async () => {
      throw new APIError("FORBIDDEN", { code: "DENIED" });
    },
  });
  await expect(
    withPreviewFrontendSession(
      deniedSession.session,
      new Request(`${deniedSession.origin}/cs-CZ/auth/consent`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          readCustomerAgentSession("account.agent-consent")
        )
    )
  ).resolves.toBe("unavailable");

  // 3. Failing review lookup on installed API
  const reviewFailure = await openInstalledAccountPreview(own, {
    getSession: async () => ({ user: verifiedUser }),
    reviewFails: true,
  });
  await expect(
    withPreviewFrontendSession(
      reviewFailure.session,
      new Request(`${reviewFailure.origin}/cs-CZ/auth/connect`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          readCustomerAgentSession("account.agent-connect")
        )
    )
  ).resolves.toBe("unavailable");

  // 4. Mid-closed installed session
  const midClosed = await openInstalledAccountPreview(own, {
    getSession: async () => ({ user: verifiedUser }),
  });
  await withPreviewFrontendSession(
    midClosed.session,
    new Request(`${midClosed.origin}/cs-CZ/auth/connect`),
    async () => {
      await midClosed.close();
      await expect(
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          readCustomerAgentSession("account.agent-connect")
        )
      ).resolves.toBe("unavailable");
    }
  );
  expect(midClosed.world.envelopes).toEqual([]);

  // 5. Escaped callback after scope closes
  const escaped = await openInstalledAccountPreview(own, {
    getSession: async () => ({ user: verifiedUser }),
  });
  let runAfterScope: (() => Promise<string>) | undefined;
  await withPreviewFrontendSession(
    escaped.session,
    new Request(`${escaped.origin}/cs-CZ/auth/connect`),
    async () => {
      const gate = Promise.withResolvers<void>();
      const pending = gate.promise.then(() =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          readCustomerAgentSession("account.agent-connect")
        )
      );
      runAfterScope = () => {
        gate.resolve();
        return pending;
      };
    }
  );
  expect(await runAfterScope?.()).toBe("unavailable");
  expect(escaped.world.envelopes).toEqual([]);

  // 6. Denied identity provider
  const deniedProvider = await openInstalledAccountPreview(own, {
    getSession: async () => ({ user: verifiedUser }),
  });
  deniedProvider.world.provider.enabled = false;
  await expect(
    withPreviewFrontendSession(
      deniedProvider.session,
      new Request(`${deniedProvider.origin}/cs-CZ/auth/connect`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          readCustomerAgentSession("account.agent-connect")
        )
    )
  ).resolves.toBe("unavailable");

  // 7. Stale / mismatched revision header on RPC response
  const staleRevision = await openInstalledAccountPreview(own, {
    getSession: async () => ({ user: verifiedUser }),
  });
  const realAnswer = staleRevision.world.provider.answer;
  staleRevision.world.provider.answer = async (request) => {
    const response = await realAnswer(request);
    if (request.method !== "POST") return response;
    const tampered = new Headers(response.headers);
    tampered.set(backendRevisionHeader, "0".repeat(40));
    tampered.set(
      previewGenerationHeader,
      response.headers.get(previewGenerationHeader) ?? ""
    );
    return new Response(response.body, {
      status: response.status,
      headers: tampered,
    });
  };
  await expect(
    withPreviewFrontendSession(
      staleRevision.session,
      new Request(`${staleRevision.origin}/cs-CZ/auth/connect`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          readCustomerAgentSession("account.agent-connect")
        )
    )
  ).resolves.toBe("unavailable");

  // 8. Missing / unsupported RPC method on installed API (only serves EmailPreferencesRpcs)
  const records = recordsFor(bindingFor(own));
  const unsupportedWorld = bootWorld(own, records);
  const { session: unsupportedSession } = await openBootSession(
    unsupportedWorld,
    unsupportedWorld.dependencies,
    conflictingAmbientConfig
  );
  await expect(
    withPreviewFrontendSession(
      unsupportedSession,
      new Request(`${originOf(own)}/cs-CZ/auth/connect`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          readCustomerAgentSession("account.agent-connect")
        )
    )
  ).resolves.toBe("unavailable");

  // 9. HTTP 500 from installed API
  const failingApi = await openInstalledAccountPreview(own, {
    getSession: async () => ({ user: verifiedUser }),
  });
  const baseAnswer = failingApi.world.provider.answer;
  failingApi.world.provider.answer = (request) =>
    request.method === "POST"
      ? Promise.resolve(new Response("boom", { status: 500 }))
      : baseAnswer(request);
  await expect(
    withPreviewFrontendSession(
      failingApi.session,
      new Request(`${failingApi.origin}/cs-CZ/auth/connect`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          readCustomerAgentSession("account.agent-connect")
        )
    )
  ).resolves.toBe("unavailable");

  // 10. Request headers unavailable inside installed preview
  const missingHeaders = await openInstalledAccountPreview(own, {
    getSession: async () => ({ user: verifiedUser }),
  });
  await expect(
    withPreviewFrontendSession(
      missingHeaders.session,
      new Request(`${missingHeaders.origin}/cs-CZ/auth/connect`),
      () =>
        withRequestHeaders(
          () => Promise.reject(new Error("Synthetic missing headers")),
          () => readCustomerAgentSession("account.agent-connect")
        )
    )
  ).resolves.toBe("unavailable");

  expect(localGetSession).not.toHaveBeenCalled();
  expect(
    reportedReadFailures("customer_agent_session_unavailable").length
  ).toBeGreaterThanOrEqual(10);
  expect(
    JSON.stringify(reportedReadFailures("customer_agent_session_unavailable"))
  ).not.toContain(sessionCookie);
  expect(
    JSON.stringify(reportedReadFailures("customer_agent_session_unavailable"))
  ).not.toContain(verifiedUser.email);
});

test("times out a stalled installed preview API at its deadline and answers unavailable without local fallback", async () => {
  localGetSessionImpl = async () => ({ user: verifiedUser });
  const stalled = await openInstalledAccountPreview(own, {
    getSession: async () => ({ user: verifiedUser }),
  });
  const posted = Promise.withResolvers<void>();
  const baseAnswer = stalled.world.provider.answer;
  stalled.world.provider.answer = (request) => {
    if (request.method !== "POST") return baseAnswer(request);
    posted.resolve();
    return new Promise<Response>(() => {});
  };

  // Keep the real page fallback runner. Advance only this request's clock and
  // only once the authenticated call has reached the stalled API.
  const runtime = await import("@/shared/backend/workspace-effect");
  const run = runtime.runWorkspaceEffectOrElse;
  const timed = spyOn(
    runtime,
    "runWorkspaceEffectOrElse"
  ).mockImplementationOnce(
    (operation, options) =>
      <A, E>(effect: Effect.Effect<A, E>) =>
        run(
          operation,
          options
        )(
          Effect.gen(function* () {
            const pending = yield* Effect.forkChild(effect);
            yield* Effect.promise(() => posted.promise);
            yield* TestClock.adjust("2999 millis");
            expect(pending.pollUnsafe()).toBeUndefined();
            yield* TestClock.adjust("1 millis");
            return yield* Fiber.join(pending);
          }).pipe(Effect.provide(TestClock.layer()))
        )
  );

  workspaceLogs.reset();
  const state = await withPreviewFrontendSession(
    stalled.session,
    new Request(`${stalled.origin}/cs-CZ/auth/connect`),
    () =>
      withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
        readCustomerAgentSession("account.agent-connect")
      )
  ).finally(() => timed.mockRestore());

  expect(state).toBe("unavailable");
  expect(localGetSession).not.toHaveBeenCalled();
  expect(
    reportedReadFailures("customer_agent_session_unavailable")
  ).toHaveLength(1);
}, 10_000);
