import "@/shared/testing/workspace-test-env";

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { testEmailAddress } from "@deskohub/test-email";
import { CallerContextLive } from "@deskohub/workspace-backend";
import type { AuthoritySession } from "@deskohub/workspace-backend/features/account/auth/customer-account-session";
import { WorkspaceSessionAuthority } from "@deskohub/workspace-backend/features/account/auth/rpc-session";
import { AdministrationAccessRpcHandlers } from "@deskohub/workspace-backend/features/administrators/administration-access-rpc-handlers";
import { ReviewAccounts } from "@deskohub/workspace-backend/features/review-accounts/backend/review-accounts.repository";
import { previewApiRoutes } from "@deskohub/workspace-cloud-run/preview-api-routes";
import {
  backendRevisionHeader,
  previewGenerationHeader,
} from "@deskohub/workspace-cloud-run/preview-generation";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  AdministrationAccessRpcs,
  CallerContext,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { APIError } from "better-auth";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import {
  Cause,
  Effect,
  Fiber,
  Layer,
  Logger,
  Predicate,
  Redacted,
  Schema,
} from "effect";
import { HttpRouter } from "effect/http";
import { Rpc, RpcGroup, RpcServer } from "effect/rpc";
import { TestClock } from "effect/testing";
import {
  type CustomerAccountSession,
  CustomerAuthentication,
} from "@/features/account/backend/customer-authentication.service";
import { testSessionProfile } from "@/features/account/backend/customer-authentication.test-utils";
import {
  CustomerAccountAccessError,
  customerAccountIdSchema,
  customerAccountUnavailable,
} from "@/features/account/customer-account";
import { reservationCustomerEmailSchema } from "@/features/reservation/reservation-contact";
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
import { AccountRoleGrants } from "../backend/account-role-grants.service";

const session: CustomerAccountSession = {
  accountId: customerAccountIdSchema.make(crypto.randomUUID()),
  email: reservationCustomerEmailSchema.make(
    testEmailAddress("current-account-administrator")
  ),
  deletionRequested: false,
  ...testSessionProfile,
};

const sessionCookie = "__Secure-better-auth.session_token=synthetic-session";
const otherSessionCookie = "__Secure-better-auth.session_token=other-session";
const noisyCookies = `${sessionCookie}; NEXT_LOCALE=cs-CZ; ph_synthetic_posthog=synthetic; __Host-workspace-marketing-pending=1`;

const verifiedUser = {
  id: "synthetic-admin-account",
  email: testEmailAddress("current-account-administrator-preview"),
  emailVerified: true,
  name: "Synthetic Administrator",
  createdAt: new Date(0),
  updatedAt: new Date(0),
  deletionRequestedAt: null,
};

let currentUser: CustomerAuthentication["Service"]["currentUser"] =
  Effect.succeed(session);
let granted: AccountRoleGrants["Service"]["has"] = () => Effect.succeed(true);
let localSessionChecks = 0;
let grantChecks = 0;
let connectionCalls = 0;
let connectionError: Error | undefined;
const requestHeadersStore = new AsyncLocalStorage<() => Promise<Headers>>();

mock.module("server-only", () => ({}));
const nextServer = await import("next/server");
mock.module("next/server", () => ({
  ...nextServer,
  after: () => {},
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
mock.module("./administrator-access-layer.server", () => ({
  administratorAccessLayer: Layer.mergeAll(
    Layer.succeed(CustomerAuthentication, {
      currentUser: Effect.suspend(() => {
        localSessionChecks += 1;
        return currentUser;
      }),
    }),
    Layer.mock(AccountRoleGrants)({
      has: (key) => {
        grantChecks += 1;
        return granted(key);
      },
    })
  ),
}));

const { isCurrentAccountAdministrator } = await import(
  "./current-account-administrator.server"
);
const { openBootSession, disposables } = requestFixtures();
const workspaceLogs = captureWorkspaceLogs();

const reportedReadFailures = (code = "administrator_check_unavailable") =>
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

const withAdminTransportEnv = async <A>(
  value: string | undefined,
  run: () => Promise<A>
) => {
  const previous = process.env.WORKSPACE_ADMIN_TRANSPORT;
  if (value === undefined) {
    delete process.env.WORKSPACE_ADMIN_TRANSPORT;
  } else {
    process.env.WORKSPACE_ADMIN_TRANSPORT = value;
  }
  try {
    return await run();
  } finally {
    if (previous === undefined) {
      delete process.env.WORKSPACE_ADMIN_TRANSPORT;
    } else {
      process.env.WORKSPACE_ADMIN_TRANSPORT = previous;
    }
  }
};

interface InstalledAdministrationApiOptions {
  readonly getSession: (headers: Headers) => Promise<AuthoritySession>;
  readonly hasGrant?: (
    key: Parameters<AccountRoleGrants["Service"]["has"]>[0]
  ) => Effect.Effect<boolean, EffectDrizzleQueryError>;
  readonly review?: boolean;
  readonly reviewFails?: boolean;
}

const serveInstalledAdministrationApi = (
  expected: PreviewProofTarget,
  options: InstalledAdministrationApiOptions
) => {
  const forwardedCookies: Array<string | null> = [];
  const grantLookups: Array<
    Parameters<AccountRoleGrants["Service"]["has"]>[0]
  > = [];
  const rawResponses: string[] = [];
  const env = apiEnv(expected);
  const handlersLayer = Layer.mergeAll(
    AdministrationAccessRpcHandlers,
    CallerContextLive,
    WorkspaceRpcSerialization,
    Logger.layer([])
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(WorkspaceSessionAuthority, {
          getSession: async ({ headers }) => {
            forwardedCookies.push(headers.get("cookie"));
            return await options.getSession(headers);
          },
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
        Layer.mock(AccountRoleGrants)({
          has: (key) => {
            grantLookups.push(key);
            return options.hasGrant
              ? options.hasGrant(key)
              : Effect.succeed(true);
          },
        })
      )
    )
  );
  const routes = previewApiRoutes(
    {
      expected,
      env,
      databaseUrl: Redacted.make(syntheticDatabaseUrl),
    },
    (path) =>
      RpcServer.layerHttp({
        group: AdministrationAccessRpcs,
        path,
        protocol: "http",
        disableFatalDefects: true,
      }).pipe(Layer.provide(handlersLayer))
  );
  const server = HttpRouter.toWebHandler(routes, { disableLogger: true });
  disposables.push(() => server.dispose());
  return {
    forwardedCookies,
    grantLookups,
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

const serveMalformedAdministrationApi = (
  expected: PreviewProofTarget,
  malformedValue: string
) => {
  const MalformedAccessRpcs = RpcGroup.make(
    Rpc.make("AdminAccess.currentAccess", {
      success: Schema.String,
    })
  ).middleware(CallerContext);
  const env = apiEnv(expected);
  const handlersLayer = Layer.mergeAll(
    MalformedAccessRpcs.toLayer(
      MalformedAccessRpcs.of({
        "AdminAccess.currentAccess": () => Effect.succeed(malformedValue),
      })
    ),
    CallerContextLive,
    WorkspaceRpcSerialization,
    Logger.layer([])
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(WorkspaceSessionAuthority, {
          getSession: async () => ({ user: verifiedUser }),
        }),
        Layer.mock(ReviewAccounts)({
          isReviewAccount: () => Effect.succeed(false),
        })
      )
    )
  );
  const routes = previewApiRoutes(
    {
      expected,
      env,
      databaseUrl: Redacted.make(syntheticDatabaseUrl),
    },
    (path) =>
      RpcServer.layerHttp({
        group: MalformedAccessRpcs,
        path,
        protocol: "http",
        disableFatalDefects: true,
      }).pipe(Layer.provide(handlersLayer))
  );
  const server = HttpRouter.toWebHandler(routes, { disableLogger: true });
  disposables.push(() => server.dispose());
  return (request: Request) => server.handler(request);
};

const openInstalledAdministrationPreview = async (
  target: PreviewProofTarget,
  options: InstalledAdministrationApiOptions
) => {
  const records = recordsFor(bindingFor(own), bindingFor(sibling));
  const world = bootWorld(target, records);
  const adminApi = serveInstalledAdministrationApi(target, options);
  world.provider.answer = adminApi.answer;
  const { session: previewSession, close } = await openBootSession(
    world,
    world.dependencies,
    conflictingAmbientConfig
  );
  return {
    world,
    adminApi,
    session: previewSession,
    close,
    origin: originOf(target),
  };
};

type InstalledAdministrationPreview = Awaited<
  ReturnType<typeof openInstalledAdministrationPreview>
>;
const signedInPreview = () =>
  openInstalledAdministrationPreview(own, {
    getSession: async () => ({ user: verifiedUser }),
  });
const readWithSession = () =>
  withRequestHeaders(
    new Headers({ cookie: sessionCookie }),
    isCurrentAccountAdministrator
  );
const readHeader = ({
  session: installed,
  origin,
}: Pick<InstalledAdministrationPreview, "session" | "origin">) =>
  withPreviewFrontendSession(
    installed,
    new Request(`${origin}/cs-CZ`),
    readWithSession
  );

const expectNoLocalAccessOrDetails = () => {
  expect(localSessionChecks).toBe(0);
  expect(grantChecks).toBe(0);
  expect(reportedReadFailures().length).toBeGreaterThanOrEqual(1);
  const serialized = JSON.stringify(workspaceLogs.records());
  expect(serialized).not.toContain(sessionCookie);
  expect(serialized).not.toContain(verifiedUser.email);
  expect(serialized).not.toContain(verifiedUser.id);
  expect(serialized).not.toContain(verifiedUser.name);
  expect(serialized).not.toContain("secret-500-body-detail");
  expect(serialized).not.toContain("not-valid-rpc-secret-body");
  expect(serialized).not.toContain("synthetic-secret-header-detail");
};

beforeEach(() => {
  currentUser = Effect.succeed(session);
  granted = () => Effect.succeed(true);
  localSessionChecks = 0;
  grantChecks = 0;
  connectionCalls = 0;
  connectionError = undefined;
});

afterEach(() => {
  workspaceLogs.reset();
});

describe("isCurrentAccountAdministrator", () => {
  test("is true for a verified session whose account holds the grant", async () => {
    expect(await isCurrentAccountAdministrator()).toBe(true);
  });

  test("is false for a signed-in account without the grant", async () => {
    granted = () => Effect.succeed(false);

    expect(await isCurrentAccountAdministrator()).toBe(false);
  });

  test("is false without a grant read for an account awaiting deletion", async () => {
    currentUser = Effect.succeed({ ...session, deletionRequested: true });

    expect(await isCurrentAccountAdministrator()).toBe(false);
    expect(grantChecks).toBe(0);
  });

  test.each([
    ["no session", Effect.succeed(null)],
    [
      "an unauthenticated session",
      Effect.fail(
        new CustomerAccountAccessError({ reason: "unauthenticated" })
      ),
    ],
    [
      "an unverified email",
      Effect.fail(
        new CustomerAccountAccessError({ reason: "unverified-email" })
      ),
    ],
  ] as const)("is false without a grant read for %s", async (_, user) => {
    currentUser = user;

    expect(await isCurrentAccountAdministrator()).toBe(false);
    expect(grantChecks).toBe(0);
  });

  test("is false when the session read fails", async () => {
    currentUser = Effect.fail(
      customerAccountUnavailable("authentication.session")
    );

    expect(await isCurrentAccountAdministrator()).toBe(false);
  });

  test("is false when the grant lookup fails", async () => {
    granted = () => Effect.die(new Error("grant lookup unavailable"));

    expect(await isCurrentAccountAdministrator()).toBe(false);
  });

  test("retains ordinary local reads outside installed preview even when WORKSPACE_ADMIN_TRANSPORT is set", async () => {
    await withAdminTransportEnv("rpc", async () => {
      expect(await isCurrentAccountAdministrator()).toBe(true);
      expect(localSessionChecks).toBe(1);
      expect(grantChecks).toBe(1);
      expect(connectionCalls).toBe(1);
    });
  });

  test("propagates connection() control flow errors without swallowing them", async () => {
    const bailout = new Error("Synthetic prerender bailout");
    connectionError = bailout;

    await expect(isCurrentAccountAdministrator()).rejects.toBe(bailout);
    expect(localSessionChecks).toBe(0);
    expect(grantChecks).toBe(0);
  });

  test("asks the installed preview API for administrator access, forwarding only the session cookie without local reads, user override, or PII", async () => {
    // Local stores disagree (signed out, no grant) while installed API has a verified administrator.
    currentUser = Effect.succeed(null);
    granted = () => Effect.succeed(false);
    const preview = await openInstalledAdministrationPreview(own, {
      getSession: async (headers) =>
        headers.get("cookie") === sessionCookie ? { user: verifiedUser } : null,
      hasGrant: (key) =>
        Effect.succeed(
          key.accountId === verifiedUser.id && key.role === "administrator"
        ),
    });

    const isAdmin = await withAdminTransportEnv("local", () =>
      withPreviewFrontendSession(
        preview.session,
        new Request(`${preview.origin}/en-US`),
        () =>
          withRequestHeaders(new Headers({ cookie: noisyCookies }), () =>
            isCurrentAccountAdministrator()
          )
      )
    );

    expect(isAdmin).toBe(true);
    expect(connectionCalls).toBe(1);
    expect(localSessionChecks).toBe(0);
    expect(grantChecks).toBe(0);
    expect(preview.adminApi.forwardedCookies).toEqual([sessionCookie]);
    expect(preview.adminApi.grantLookups).toEqual([
      {
        accountId: customerAccountIdSchema.make(verifiedUser.id),
        role: "administrator",
      },
    ]);
    expect(preview.world.envelopes.map(({ method }) => method)).toEqual([
      "GET",
      "POST",
    ]);
    expect(
      preview.world.envelopes.every(
        (envelope) =>
          envelope.bound && envelope.authorized && envelope.privateRequest
      )
    ).toBe(true);
    expect(preview.adminApi.rawResponses).toHaveLength(1);
    const [wireBody] = preview.adminApi.rawResponses;
    expect(wireBody).not.toContain(verifiedUser.email);
    expect(wireBody).not.toContain(verifiedUser.id);
    expect(wireBody).not.toContain(verifiedUser.name);
    expect(reportedReadFailures()).toEqual([]);
  });

  test("isolates administrator visibility across two installed preview deployments and re-reads revocations", async () => {
    let ownHasGrant = true;
    const ownPreview = await openInstalledAdministrationPreview(own, {
      getSession: async (headers) =>
        headers.get("cookie") === sessionCookie ? { user: verifiedUser } : null,
      hasGrant: () => Effect.succeed(ownHasGrant),
    });
    const siblingPreview = await openInstalledAdministrationPreview(sibling, {
      getSession: async (headers) =>
        headers.get("cookie") === sessionCookie ||
        headers.get("cookie") === otherSessionCookie
          ? { user: verifiedUser }
          : null,
      hasGrant: () => Effect.succeed(false),
    });

    const [ownAdmin, siblingAdmin] = await Promise.all([
      readHeader(ownPreview),
      readHeader(siblingPreview),
    ]);

    expect(ownAdmin).toBe(true);
    expect(siblingAdmin).toBe(false);

    ownHasGrant = false;
    const afterRevoke = await readHeader(ownPreview);
    expect(afterRevoke).toBe(false);
    expect(localSessionChecks).toBe(0);
    expect(grantChecks).toBe(0);
  });

  test("hides the admin entry for non-administrators, pending deletion, unverified, and stale sessions on installed preview without falling back locally", async () => {
    // Local authority always grants administrator so any local fallback flips false -> true.
    currentUser = Effect.succeed(session);
    granted = () => Effect.succeed(true);

    const nonAdminPreview = await openInstalledAdministrationPreview(own, {
      getSession: async () => ({ user: verifiedUser }),
      hasGrant: () => Effect.succeed(false),
    });
    await expect(readHeader(nonAdminPreview)).resolves.toBe(false);

    const deletionPreview = await openInstalledAdministrationPreview(own, {
      getSession: async () => ({
        user: { ...verifiedUser, deletionRequestedAt: new Date(0) },
      }),
      hasGrant: () => Effect.succeed(true),
    });
    await expect(readHeader(deletionPreview)).resolves.toBe(false);
    expect(deletionPreview.adminApi.grantLookups).toEqual([]);

    const unverifiedPreview = await openInstalledAdministrationPreview(own, {
      getSession: async () => ({
        user: { ...verifiedUser, emailVerified: false },
      }),
      hasGrant: () => Effect.succeed(true),
    });
    await expect(readHeader(unverifiedPreview)).resolves.toBe(false);
    expect(unverifiedPreview.adminApi.grantLookups).toEqual([]);

    const stalePreview = await openInstalledAdministrationPreview(own, {
      getSession: async () => null,
      hasGrant: () => Effect.succeed(true),
    });
    await expect(readHeader(stalePreview)).resolves.toBe(false);
    expect(stalePreview.adminApi.grantLookups).toEqual([]);

    expect(localSessionChecks).toBe(0);
    expect(grantChecks).toBe(0);
    expect(reportedReadFailures()).toEqual([]);
  });

  test("refuses locally without calling the installed preview API or local auth when no customer credential is present", async () => {
    currentUser = Effect.succeed(session);
    granted = () => Effect.succeed(true);
    const preview = await openInstalledAdministrationPreview(own, {
      getSession: async () => ({ user: verifiedUser }),
      hasGrant: () => Effect.succeed(true),
    });

    const anonymousCookies = [
      "",
      "guest=synthetic; NEXT_LOCALE=cs-CZ",
      "__Secure-better-auth.session_token=",
      "better-auth.session_token=",
    ];
    for (const cookieHeader of anonymousCookies) {
      const isAdmin = await withPreviewFrontendSession(
        preview.session,
        new Request(`${preview.origin}/cs-CZ`),
        () =>
          withRequestHeaders(
            cookieHeader
              ? new Headers({ cookie: cookieHeader })
              : new Headers(),
            () => isCurrentAccountAdministrator()
          )
      );
      expect(isAdmin).toBe(false);
    }

    expect(connectionCalls).toBe(anonymousCookies.length);
    expect(preview.world.envelopes).toEqual([]);
    expect(localSessionChecks).toBe(0);
    expect(grantChecks).toBe(0);
    expect(reportedReadFailures()).toEqual([]);
  });

  test("hides the entry when the session lookup throws", async () => {
    const throwingSession = await openInstalledAdministrationPreview(own, {
      getSession: async () => {
        throw new Error("Synthetic session authority failure");
      },
    });
    await expect(readHeader(throwingSession)).resolves.toBe(false);
    expectNoLocalAccessOrDetails();
  });
  test("hides the entry when the session is denied", async () => {
    const deniedSession = await openInstalledAdministrationPreview(own, {
      getSession: async () => {
        throw new APIError("FORBIDDEN", { code: "DENIED" });
      },
    });
    await expect(readHeader(deniedSession)).resolves.toBe(false);
    expectNoLocalAccessOrDetails();
  });
  test("hides the entry when the grant lookup fails", async () => {
    const grantFailure = await openInstalledAdministrationPreview(own, {
      getSession: async () => ({ user: verifiedUser }),
      hasGrant: () =>
        Effect.fail(
          new EffectDrizzleQueryError({
            query: "select 1",
            params: [],
            cause: Cause.fail(new Error("Synthetic grant lookup failure")),
          })
        ),
    });
    await expect(readHeader(grantFailure)).resolves.toBe(false);
    expectNoLocalAccessOrDetails();
  });
  test("hides the entry when the review lookup fails", async () => {
    const reviewFailure = await openInstalledAdministrationPreview(own, {
      getSession: async () => ({ user: verifiedUser }),
      reviewFails: true,
    });
    await expect(readHeader(reviewFailure)).resolves.toBe(false);
    expectNoLocalAccessOrDetails();
  });
  test("hides the entry when the session closes during the request", async () => {
    const midClosed = await signedInPreview();
    await withPreviewFrontendSession(
      midClosed.session,
      new Request(`${midClosed.origin}/cs-CZ`),
      async () => {
        await midClosed.close();
        await expect(readWithSession()).resolves.toBe(false);
      }
    );
    expect(midClosed.world.envelopes).toEqual([]);
    expectNoLocalAccessOrDetails();
  });
  test("hides the entry when a callback runs after the request", async () => {
    const escaped = await signedInPreview();
    let runAfterScope: (() => Promise<boolean>) | undefined;
    await withPreviewFrontendSession(
      escaped.session,
      new Request(`${escaped.origin}/cs-CZ`),
      async () => {
        const gate = Promise.withResolvers<void>();
        const pending = gate.promise.then(() => readWithSession());
        runAfterScope = () => {
          gate.resolve();
          return pending;
        };
      }
    );
    expect(await runAfterScope?.()).toBe(false);
    expect(escaped.world.envelopes).toEqual([]);
    expectNoLocalAccessOrDetails();
  });
  test("hides the entry when the identity provider refuses the request", async () => {
    const deniedProvider = await signedInPreview();
    deniedProvider.world.provider.enabled = false;
    await expect(readHeader(deniedProvider)).resolves.toBe(false);
    expectNoLocalAccessOrDetails();
  });
  test("hides the entry when the API has no access method", async () => {
    const unsupportedRecords = recordsFor(bindingFor(own));
    const unsupportedWorld = bootWorld(own, unsupportedRecords);
    const { session: unsupportedSession } = await openBootSession(
      unsupportedWorld,
      unsupportedWorld.dependencies,
      conflictingAmbientConfig
    );
    await expect(
      readHeader({ session: unsupportedSession, origin: originOf(own) })
    ).resolves.toBe(false);
    expectNoLocalAccessOrDetails();
  });
  test("hides the entry when the API returns an error page", async () => {
    const failingApi = await signedInPreview();
    const failingBaseAnswer = failingApi.world.provider.answer;
    failingApi.world.provider.answer = (request) =>
      request.method === "POST"
        ? Promise.resolve(
            new Response("secret-500-body-detail", { status: 500 })
          )
        : failingBaseAnswer(request);
    await expect(readHeader(failingApi)).resolves.toBe(false);
    expectNoLocalAccessOrDetails();
  });
  test("hides the entry when the API sends an unknown access decision", async () => {
    const malformedRecords = recordsFor(bindingFor(own));
    const malformedWorld = bootWorld(own, malformedRecords);
    malformedWorld.provider.answer = serveMalformedAdministrationApi(
      own,
      "admin"
    );
    const { session: malformedSession } = await openBootSession(
      malformedWorld,
      malformedWorld.dependencies,
      conflictingAmbientConfig
    );
    await expect(
      readHeader({ session: malformedSession, origin: originOf(own) })
    ).resolves.toBe(false);
    expectNoLocalAccessOrDetails();
  });
  test("hides the entry when the API redirects", async () => {
    const redirectApi = await signedInPreview();
    const redirectBaseAnswer = redirectApi.world.provider.answer;
    redirectApi.world.provider.answer = (request) =>
      request.method === "POST"
        ? Promise.resolve(
            new Response(null, {
              status: 302,
              headers: { location: "https://redirect.example.test/admin" },
            })
          )
        : redirectBaseAnswer(request);
    await expect(readHeader(redirectApi)).resolves.toBe(false);
    expectNoLocalAccessOrDetails();
  });
  test("hides the entry when the request headers are unavailable", async () => {
    const missingHeaders = await signedInPreview();
    await expect(
      withPreviewFrontendSession(
        missingHeaders.session,
        new Request(`${missingHeaders.origin}/cs-CZ`),
        () =>
          withRequestHeaders(
            () => Promise.reject(new Error("synthetic-secret-header-detail")),
            () => isCurrentAccountAdministrator()
          )
      )
    ).resolves.toBe(false);
    expectNoLocalAccessOrDetails();
  });
  const changedReplies: ReadonlyArray<
    readonly [string, (response: Response) => Response]
  > = [
    [
      "revision",
      (response) => {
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
      },
    ],
    [
      "generation",
      (response) => {
        const tampered = new Headers(response.headers);
        tampered.set(previewGenerationHeader, "tampered-generation");
        return new Response(response.body, {
          status: response.status,
          headers: tampered,
        });
      },
    ],
    [
      "content type",
      (response) => {
        const headers = new Headers(response.headers);
        headers.set("content-type", "text/html");
        return new Response("<html>not-rpc</html>", { status: 200, headers });
      },
    ],
    [
      "binary body",
      (response) => {
        return new Response(
          new TextEncoder().encode("not-valid-rpc-secret-body"),
          {
            status: 200,
            headers: response.headers,
          }
        );
      },
    ],
  ];
  test.each(changedReplies)(
    "hides the entry when the reply has an invalid %s",
    async (_issue, change) => {
      const preview = await signedInPreview();
      const answer = preview.world.provider.answer;
      preview.world.provider.answer = async (request) => {
        const response = await answer(request);
        return request.method === "POST" ? change(response) : response;
      };
      await expect(readHeader(preview)).resolves.toBe(false);
      expectNoLocalAccessOrDetails();
    }
  );
  test("times out a stalled installed preview API at its deadline and answers false without local fallback", async () => {
    currentUser = Effect.succeed(session);
    granted = () => Effect.succeed(true);
    const stalled = await openInstalledAdministrationPreview(own, {
      getSession: async () => ({ user: verifiedUser }),
    });
    const posted = Promise.withResolvers<void>();
    const baseAnswer = stalled.world.provider.answer;
    stalled.world.provider.answer = (request) => {
      if (request.method !== "POST") return baseAnswer(request);
      posted.resolve();
      return new Promise<Response>(() => {});
    };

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
    const isAdmin = await withPreviewFrontendSession(
      stalled.session,
      new Request(`${stalled.origin}/cs-CZ`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          isCurrentAccountAdministrator()
        )
    ).finally(() => timed.mockRestore());

    expect(isAdmin).toBe(false);
    expect(localSessionChecks).toBe(0);
    expect(grantChecks).toBe(0);
    expect(reportedReadFailures()).toHaveLength(1);
  }, 10_000);
});
