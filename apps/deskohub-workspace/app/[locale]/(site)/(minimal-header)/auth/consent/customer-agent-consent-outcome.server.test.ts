import "@/shared/testing/workspace-test-env";

import { afterEach, describe, expect, mock, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { DotyposService } from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import {
  AccountPageRpcHandlers,
  CallerContextLive,
} from "@deskohub/workspace-backend";
import { makeRecordingAdvisoryLock } from "@deskohub/workspace-backend/db/postgres-advisory-lock.test-utils";
import { makeRecordingWorkspaceDatabase } from "@deskohub/workspace-backend/db/recording-database.test-utils";
import { ContainerAccountReaders } from "@deskohub/workspace-backend/features/account/auth/container-auth";
import type { AuthoritySession } from "@deskohub/workspace-backend/features/account/auth/customer-account-session";
import { WorkspaceSessionAuthority } from "@deskohub/workspace-backend/features/account/auth/rpc-session";
import {
  CustomerAgentAuthorizationError,
  customerAgentClientIdSchema,
} from "@deskohub/workspace-backend/features/account/backend/auth/customer-agent-authorization.service";
import { ReviewAccounts } from "@deskohub/workspace-backend/features/review-accounts/backend/review-accounts.repository";
import { previewExternalProviders } from "@deskohub/workspace-backend/shared/preview-external-providers";
import { previewApiRoutes } from "@deskohub/workspace-cloud-run/preview-api-routes";
import {
  backendRevisionHeader,
  previewGenerationHeader,
} from "@deskohub/workspace-cloud-run/preview-generation";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  AccountPageRpcs,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import {
  ConfigProvider,
  Effect,
  Layer,
  Logger,
  Option,
  Predicate,
  Redacted,
  Schema,
} from "effect";
import { HttpRouter } from "effect/http";
import { RpcServer } from "effect/rpc";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  signInPurposeParam,
  signInReturnParam,
} from "@/features/account/routes";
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
const noisyCookies = `${sessionCookie}; NEXT_LOCALE=cs-CZ; ph_synthetic_posthog=synthetic`;
const agentClientId = "https://agent.example/oauth/client.json";
const brandedClientId = Schema.decodeSync(customerAgentClientIdSchema)(
  agentClientId
);

const verifiedUser = {
  id: "synthetic-account-1",
  email: testEmailAddress("agent-consent-page"),
  emailVerified: true,
  name: "Synthetic Customer",
  createdAt: new Date(0),
  updatedAt: new Date(0),
  deletionRequestedAt: null,
};

class RedirectSignal extends Error {
  constructor(readonly location: string) {
    super(`Redirected to ${location}`);
  }
}

const requestHeadersStore = new AsyncLocalStorage<() => Promise<Headers>>();

mock.module("server-only", () => ({}));
const nextServer = await import("next/server");
mock.module("next/server", () => ({
  ...nextServer,
  connection: () => Promise.resolve(),
}));
mock.module("next/root-params", () => ({
  locale: () => Promise.resolve("en-US"),
}));
const navigation = await import("next/navigation");
mock.module("next/navigation", () => ({
  ...navigation,
  redirect: (location: string) => {
    throw new RedirectSignal(location);
  },
}));
const nextHeaders = await import("next/headers");
mock.module("next/headers", () => ({
  ...nextHeaders,
  headers: () => {
    const read = requestHeadersStore.getStore();
    if (!read) return Promise.resolve(new Headers());
    return read();
  },
}));

let localGetSessionImpl: (input: {
  readonly headers: Headers;
}) => Promise<AuthoritySession> = async () => ({ user: verifiedUser });
let localFindClientImpl: (input: {
  readonly query: { readonly client_id: string };
  readonly headers: Headers;
}) => Promise<unknown> = async () => ({
  client_id: agentClientId,
  client_name: "Local Process Agent",
});
let localAdminAccessImpl: Effect.Effect<{ readonly kind: string }, Error> =
  Effect.succeed({ kind: "administrator" });

const localGetSession = mock((input: { readonly headers: Headers }) =>
  localGetSessionImpl(input)
);
const localFindClient = mock(
  (input: {
    readonly query: { readonly client_id: string };
    readonly headers: Headers;
  }) => localFindClientImpl(input)
);
const localAdminRead = mock(() => localAdminAccessImpl);

mock.module("@/features/account/server/auth.server", () => ({
  auth: {
    api: {
      getSession: localGetSession,
      getOAuthClientPublic: localFindClient,
    },
  },
  customerMcpResource: "http://localhost:3000/api/mcp",
}));

const currentAdministrator = await import(
  "@/features/administrators/backend/current-administrator"
);
mock.module("@/features/administrators/backend/current-administrator", () => ({
  ...currentAdministrator,
  currentAdministratorAccess: Effect.suspend(() => localAdminRead()),
}));
mock.module(
  "@/features/administrators/server/administrator-access-layer.server",
  () => ({ administratorAccessLayer: Layer.empty })
);

mock.module("@/features/account/components/customer-agent-notice", () => ({
  CustomerAgentNotice: ({ notice }: { readonly notice: string }) =>
    createElement("p", { "data-notice": notice }),
}));
mock.module("@/features/account/components/customer-agent-consent", () => ({
  CustomerAgentConsent: ({
    administration,
    client,
    redirect,
    scopes,
  }: {
    readonly administration: boolean;
    readonly client: { readonly name: string; readonly host?: string };
    readonly redirect: { readonly host: string };
    readonly scopes: ReadonlyArray<string>;
  }) =>
    createElement("form", {
      "data-administration": String(administration),
      "data-client": client.name,
      "data-client-host": client.host,
      "data-redirect-host": redirect.host,
      "data-scopes": scopes.join(" "),
    }),
}));

const { default: CustomerAgentConsentPage } = await import("./page");
const { readCustomerAgentConsentDecision } = await import(
  "@/features/account/components/customer-agent-consent.server"
);
const { openBootSession, disposables } = requestFixtures();
const workspaceLogs = captureWorkspaceLogs();

const withRequestHeaders = <A>(
  headers: Headers | (() => Promise<Headers>),
  run: () => Promise<A>
) =>
  requestHeadersStore.run(
    Predicate.isFunction(headers) ? headers : async () => headers,
    run
  );

const inAnHour = () => String(Math.floor(Date.now() / 1000) + 3600);

const consentQuery = (overrides: Record<string, string> = {}) => ({
  client_id: agentClientId,
  redirect_uri: "https://agent.example/callback",
  scope: "reservations:read offline_access",
  exp: inAnHour(),
  sig: "signature",
  ...overrides,
});

const renderConsentPage = async (query: Record<string, string>) => {
  const page: ReactNode = await CustomerAgentConsentPage({
    searchParams: Promise.resolve(query),
  });
  return renderToStaticMarkup(page);
};

const attributeOf = (markup: string, attribute: string) =>
  new RegExp(`<main[^>]*>.*?${attribute}="([^"]*)"`, "s").exec(markup)?.[1];

const noticeOf = (markup: string) => attributeOf(markup, "data-notice");

type DirectoryOption =
  | { readonly kind: "found"; readonly name: string; readonly host?: string }
  | { readonly kind: "missing" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "unconfigured" };

interface InstalledConsentApiOptions {
  readonly getSession: (headers: Headers) => Promise<AuthoritySession>;
  readonly directory?: DirectoryOption;
  readonly administrator?: boolean;
  readonly grantFails?: boolean;
  readonly review?: boolean;
  readonly hostRole?: "api" | "tasks-worker";
}

const serveInstalledConsentApi = async (
  expected: PreviewProofTarget,
  options: InstalledConsentApiOptions
) => {
  const forwardedCookies: Array<string | null> = [];
  const rawResponses: string[] = [];
  const directoryLookups: string[] = [];
  const database = await makeRecordingWorkspaceDatabase((sql) => {
    if (sql.includes('"account_role_grants"')) {
      if (options.grantFails) {
        throw new Error("Synthetic grant lookup failure");
      }
      return options.administrator ? [[verifiedUser.id]] : [];
    }
    return [];
  });
  const lock = makeRecordingAdvisoryLock();

  const directoryOption: DirectoryOption = options.directory ?? {
    kind: "found",
    name: "Preview Host Agent",
    host: "agent.example",
  };
  const readersLayer =
    directoryOption.kind === "unconfigured"
      ? Layer.succeed(ContainerAccountReaders, null)
      : Layer.succeed(
          ContainerAccountReaders,
          ContainerAccountReaders.fromAuthority(
            {
              listPasskeys: () => Promise.resolve([]),
              getOAuthConsents: () => Promise.resolve([]),
            },
            {
              find: (clientId) =>
                Effect.suspend(() => {
                  directoryLookups.push(clientId);
                  if (directoryOption.kind === "unavailable") {
                    return Effect.fail(
                      new CustomerAgentAuthorizationError({
                        reason: "unavailable",
                      })
                    );
                  }
                  if (directoryOption.kind === "missing") {
                    return Effect.succeed(Option.none());
                  }
                  return Effect.succeed(
                    Option.some({
                      clientId: brandedClientId,
                      name: directoryOption.name,
                      ...(directoryOption.host !== undefined && {
                        host: directoryOption.host,
                      }),
                    })
                  );
                }),
            }
          )
        );

  const env = apiEnv(expected);
  const handlersLayer = Layer.mergeAll(
    AccountPageRpcHandlers,
    CallerContextLive,
    WorkspaceRpcSerialization,
    Logger.layer([])
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        database.layer,
        lock.layer,
        Layer.succeed(WorkspaceSessionAuthority, {
          getSession: async ({ headers }) => {
            forwardedCookies.push(headers.get("cookie"));
            return await options.getSession(headers);
          },
        }),
        Layer.mock(ReviewAccounts)({
          isReviewAccount: () => Effect.succeed(options.review ?? false),
        }),
        readersLayer,
        previewExternalProviders({
          binding: bindingFor(expected),
          role: options.hostRole ?? "api",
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
    (path) =>
      RpcServer.layerHttp({
        group: AccountPageRpcs,
        path,
        protocol: "http",
        disableFatalDefects: true,
      }).pipe(Layer.provide(handlersLayer))
  );
  const server = HttpRouter.toWebHandler(routes, { disableLogger: true });
  disposables.push(() => server.dispose());
  return {
    database,
    directoryLookups,
    forwardedCookies,
    rawResponses,
    answer: async (request: Request) => {
      const response = await server.handler(request);
      if (request.method === "POST") {
        rawResponses.push(await response.clone().text());
      }
      return response;
    },
  };
};

const openInstalledConsentPreview = async (
  target: PreviewProofTarget,
  options: InstalledConsentApiOptions
) => {
  const records = recordsFor(bindingFor(own), bindingFor(sibling));
  const world = bootWorld(target, records);
  const api = await serveInstalledConsentApi(target, options);
  world.provider.answer = api.answer;
  const { session, close } = await openBootSession(
    world,
    world.dependencies,
    conflictingAmbientConfig
  );
  return {
    world,
    api,
    session,
    close,
    origin: originOf(target),
  };
};

const expectNoLocalCalls = () => {
  expect(localGetSession).not.toHaveBeenCalled();
  expect(localFindClient).not.toHaveBeenCalled();
  expect(localAdminRead).not.toHaveBeenCalled();
};

afterEach(() => {
  localGetSession.mockClear();
  localFindClient.mockClear();
  localAdminRead.mockClear();
  localGetSessionImpl = async () => ({ user: verifiedUser });
  localFindClientImpl = async () => ({
    client_id: agentClientId,
    client_name: "Local Process Agent",
  });
  localAdminAccessImpl = Effect.succeed({ kind: "administrator" });
  workspaceLogs.reset();
});

describe("CustomerAgentConsentPage preview routing", () => {
  test("preserves ordinary local reads outside any installed preview scope", async () => {
    localAdminAccessImpl = Effect.succeed({ kind: "customer" });
    const markup = await withRequestHeaders(
      new Headers({ cookie: sessionCookie }),
      () => renderConsentPage(consentQuery())
    );

    expect(attributeOf(markup, "data-client")).toBe("Local Process Agent");
    expect(attributeOf(markup, "data-client-host")).toBe("agent.example");
    expect(attributeOf(markup, "data-administration")).toBe("false");
    expect(localGetSession).toHaveBeenCalledTimes(1);
    expect(localFindClient).toHaveBeenCalledTimes(1);
    expect(localAdminRead).not.toHaveBeenCalled();

    localAdminAccessImpl = Effect.succeed({ kind: "administrator" });
    const adminMarkup = await withRequestHeaders(
      new Headers({ cookie: sessionCookie }),
      () =>
        renderConsentPage(
          consentQuery({ scope: "administration offline_access" })
        )
    );
    expect(attributeOf(adminMarkup, "data-administration")).toBe("true");
    expect(localAdminRead).toHaveBeenCalledTimes(1);
  });

  test("renders installed preview client and skips DB when administration is not requested, with no local reads or sensitive wire data", async () => {
    const preview = await openInstalledConsentPreview(own, {
      getSession: async (headers) =>
        headers.get("cookie") === sessionCookie ? { user: verifiedUser } : null,
      directory: {
        kind: "found",
        name: "Installed Preview Agent",
        host: "agent.example",
      },
      administrator: true,
    });

    const markup = await withPreviewFrontendSession(
      preview.session,
      new Request(`${preview.origin}/en-US/auth/consent`),
      () =>
        withRequestHeaders(new Headers({ cookie: noisyCookies }), () =>
          renderConsentPage(consentQuery())
        )
    );

    expect(attributeOf(markup, "data-client")).toBe("Installed Preview Agent");
    expect(attributeOf(markup, "data-client-host")).toBe("agent.example");
    expect(attributeOf(markup, "data-redirect-host")).toBe("agent.example");
    expect(attributeOf(markup, "data-scopes")).toBe(
      "reservations:read offline_access"
    );
    expect(attributeOf(markup, "data-administration")).toBe("false");
    expectNoLocalCalls();
    expect(preview.api.forwardedCookies).toEqual([
      sessionCookie,
      sessionCookie,
    ]);
    expect(preview.api.directoryLookups).toEqual([agentClientId]);
    expect(preview.api.database.statements).toEqual([]);
    expect(preview.api.rawResponses).toHaveLength(2);
    for (const wireBody of preview.api.rawResponses) {
      expect(wireBody).not.toContain(verifiedUser.email);
      expect(wireBody).not.toContain(verifiedUser.id);
      expect(wireBody).not.toContain(verifiedUser.name);
      expect(wireBody).not.toContain(sessionCookie);
    }
  });

  test("reads administrator grant from the installed API database when administration is requested", async () => {
    const adminPreview = await openInstalledConsentPreview(own, {
      getSession: async () => ({ user: verifiedUser }),
      administrator: true,
    });
    const adminMarkup = await withPreviewFrontendSession(
      adminPreview.session,
      new Request(`${adminPreview.origin}/en-US/auth/consent`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          renderConsentPage(
            consentQuery({ scope: "administration offline_access" })
          )
        )
    );
    expect(attributeOf(adminMarkup, "data-client")).toBe("Preview Host Agent");
    expect(attributeOf(adminMarkup, "data-administration")).toBe("true");
    expect(
      adminPreview.api.database.statements.some((s) =>
        s.sql.includes('"account_role_grants"')
      )
    ).toBe(true);

    // Local authority still says administrator, but the installed preview DB
    // has no grant: administration-only must be denied without local fallback.
    const customerPreview = await openInstalledConsentPreview(own, {
      getSession: async () => ({ user: verifiedUser }),
      administrator: false,
    });
    const deniedMarkup = await withPreviewFrontendSession(
      customerPreview.session,
      new Request(`${customerPreview.origin}/en-US/auth/consent`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          renderConsentPage(
            consentQuery({ scope: "administration offline_access" })
          )
        )
    );
    expect(noticeOf(deniedMarkup)).toBe("administration-only");

    // Mixed scopes without grant drop administration and keep customer scopes.
    const mixedMarkup = await withPreviewFrontendSession(
      customerPreview.session,
      new Request(`${customerPreview.origin}/en-US/auth/consent`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          renderConsentPage(
            consentQuery({
              scope: "reservations:read administration offline_access",
            })
          )
        )
    );
    expect(attributeOf(mixedMarkup, "data-client")).toBe("Preview Host Agent");
    expect(attributeOf(mixedMarkup, "data-administration")).toBe("false");

    // Review account never sees administration even if a grant row existed.
    const reviewPreview = await openInstalledConsentPreview(own, {
      getSession: async () => ({ user: verifiedUser }),
      review: true,
      administrator: true,
    });
    const reviewMarkup = await withPreviewFrontendSession(
      reviewPreview.session,
      new Request(`${reviewPreview.origin}/en-US/auth/consent`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          renderConsentPage(
            consentQuery({ scope: "administration offline_access" })
          )
        )
    );
    expect(noticeOf(reviewMarkup)).toBe("administration-only");

    expectNoLocalCalls();
  });

  test("preserves exact notice precedence when public client is missing, directory is unavailable/unconfigured, or grant is unavailable", async () => {
    const missingClient = await openInstalledConsentPreview(own, {
      getSession: async () => ({ user: verifiedUser }),
      directory: { kind: "missing" },
    });
    const unknownMarkup = await withPreviewFrontendSession(
      missingClient.session,
      new Request(`${missingClient.origin}/en-US/auth/consent`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          renderConsentPage(consentQuery())
        )
    );
    expect(noticeOf(unknownMarkup)).toBe("unknown-request");

    const unconfiguredDirectory = await openInstalledConsentPreview(own, {
      getSession: async () => ({ user: verifiedUser }),
      directory: { kind: "unconfigured" },
      administrator: false,
    });
    const unconfiguredCustomer = await withPreviewFrontendSession(
      unconfiguredDirectory.session,
      new Request(`${unconfiguredDirectory.origin}/en-US/auth/consent`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          renderConsentPage(consentQuery())
        )
    );
    expect(noticeOf(unconfiguredCustomer)).toBe("unavailable");

    // Administration-only without grant takes precedence even when the host
    // directory is unconfigured or unavailable, matching resolveCustomerAgentConsentOutcome.
    const unconfiguredAdminOnly = await withPreviewFrontendSession(
      unconfiguredDirectory.session,
      new Request(`${unconfiguredDirectory.origin}/en-US/auth/consent`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          renderConsentPage(
            consentQuery({ scope: "administration offline_access" })
          )
        )
    );
    expect(noticeOf(unconfiguredAdminOnly)).toBe("administration-only");

    const unavailableDirectory = await openInstalledConsentPreview(own, {
      getSession: async () => ({ user: verifiedUser }),
      directory: { kind: "unavailable" },
      administrator: true,
    });
    const dirFailureMarkup = await withPreviewFrontendSession(
      unavailableDirectory.session,
      new Request(`${unavailableDirectory.origin}/en-US/auth/consent`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          renderConsentPage(
            consentQuery({ scope: "administration offline_access" })
          )
        )
    );
    expect(noticeOf(dirFailureMarkup)).toBe("unavailable");

    const failingGrant = await openInstalledConsentPreview(own, {
      getSession: async () => ({ user: verifiedUser }),
      grantFails: true,
    });
    const grantFailureMarkup = await withPreviewFrontendSession(
      failingGrant.session,
      new Request(`${failingGrant.origin}/en-US/auth/consent`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          renderConsentPage(
            consentQuery({ scope: "administration offline_access" })
          )
        )
    );
    expect(noticeOf(grantFailureMarkup)).toBe("unavailable");

    // Grant DB failure does not affect a non-administration consent request.
    const nonAdminWithFailingGrant = await withPreviewFrontendSession(
      failingGrant.session,
      new Request(`${failingGrant.origin}/en-US/auth/consent`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          renderConsentPage(consentQuery())
        )
    );
    expect(attributeOf(nonAdminWithFailingGrant, "data-client")).toBe(
      "Preview Host Agent"
    );

    expectNoLocalCalls();
  });

  test("preserves malformed, expired, signed-out, unverified, and deletion-pending ordering without calling consent reads", async () => {
    const preview = await openInstalledConsentPreview(own, {
      getSession: async (headers) =>
        headers.get("cookie") === sessionCookie ? { user: verifiedUser } : null,
      administrator: true,
    });

    // Malformed / expired with signed-out visitor stops before redirect and
    // never touches the directory or grant DB.
    const unsignedMarkup = await withPreviewFrontendSession(
      preview.session,
      new Request(`${preview.origin}/en-US/auth/consent`),
      () =>
        withRequestHeaders(new Headers(), () =>
          renderConsentPage(consentQuery({ sig: "" }))
        )
    );
    const expiredMarkup = await withPreviewFrontendSession(
      preview.session,
      new Request(`${preview.origin}/en-US/auth/consent`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          renderConsentPage(
            consentQuery({ exp: String(Math.floor(Date.now() / 1000) - 60) })
          )
        )
    );
    expect(noticeOf(unsignedMarkup)).toBe("unknown-request");
    expect(noticeOf(expiredMarkup)).toBe("expired");
    expect(preview.api.directoryLookups).toEqual([]);
    expect(preview.api.database.statements).toEqual([]);

    // Signed-out visitor redirects to sign-in without calling consent reads.
    const query = consentQuery();
    const redirectPromise = withPreviewFrontendSession(
      preview.session,
      new Request(`${preview.origin}/en-US/auth/consent`),
      () => withRequestHeaders(new Headers(), () => renderConsentPage(query))
    );
    await expect(redirectPromise).rejects.toBeInstanceOf(RedirectSignal);
    const location = await redirectPromise.catch(
      (signal: RedirectSignal) => signal.location
    );
    const target = new URL(location, "https://site.test");
    expect(target.pathname).toBe("/en-US/auth/sign-in");
    expect(target.searchParams.get(signInPurposeParam)).toBe("assistant");
    const returnTo = new URL(
      target.searchParams.get(signInReturnParam) ?? "",
      "https://site.test"
    );
    expect(returnTo.pathname).toBe("/en-US/auth/consent");
    expect(Object.fromEntries(returnTo.searchParams)).toEqual(query);
    expect(preview.api.directoryLookups).toEqual([]);

    // Unverified email redirects to sign-in.
    const unverifiedPreview = await openInstalledConsentPreview(own, {
      getSession: async () => ({
        user: { ...verifiedUser, emailVerified: false },
      }),
    });
    await expect(
      withPreviewFrontendSession(
        unverifiedPreview.session,
        new Request(`${unverifiedPreview.origin}/en-US/auth/consent`),
        () =>
          withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
            renderConsentPage(consentQuery())
          )
      )
    ).rejects.toBeInstanceOf(RedirectSignal);
    expect(unverifiedPreview.api.directoryLookups).toEqual([]);

    // Deletion-pending shows deletion-pending notice without consent reads.
    const deletionPreview = await openInstalledConsentPreview(own, {
      getSession: async () => ({
        user: { ...verifiedUser, deletionRequestedAt: new Date(0) },
      }),
    });
    const deletionMarkup = await withPreviewFrontendSession(
      deletionPreview.session,
      new Request(`${deletionPreview.origin}/en-US/auth/consent`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          renderConsentPage(consentQuery())
        )
    );
    expect(noticeOf(deletionMarkup)).toBe("deletion-pending");
    expect(deletionPreview.api.directoryLookups).toEqual([]);

    expectNoLocalCalls();
  });

  test("re-reads the caller on Account.agentConsent when the session changes after Account.agentSession", async () => {
    // 1. Session revoked between Account.agentSession and Account.agentConsent -> redirect to sign-in.
    let revokedCall = 0;
    const revokedPreview = await openInstalledConsentPreview(own, {
      getSession: async () => {
        revokedCall += 1;
        return revokedCall === 1 ? { user: verifiedUser } : null;
      },
      administrator: true,
    });
    await expect(
      withPreviewFrontendSession(
        revokedPreview.session,
        new Request(`${revokedPreview.origin}/en-US/auth/consent`),
        () =>
          withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
            renderConsentPage(
              consentQuery({ scope: "administration offline_access" })
            )
          )
      )
    ).rejects.toBeInstanceOf(RedirectSignal);
    expect(revokedPreview.api.directoryLookups).toEqual([]);
    expect(revokedPreview.api.database.statements).toEqual([]);

    // 2. Email becomes unverified between calls -> redirect to sign-in.
    let unverifiedCall = 0;
    const unverifiedPreview = await openInstalledConsentPreview(own, {
      getSession: async () => {
        unverifiedCall += 1;
        return {
          user: { ...verifiedUser, emailVerified: unverifiedCall === 1 },
        };
      },
      administrator: true,
    });
    await expect(
      withPreviewFrontendSession(
        unverifiedPreview.session,
        new Request(`${unverifiedPreview.origin}/en-US/auth/consent`),
        () =>
          withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
            renderConsentPage(
              consentQuery({ scope: "administration offline_access" })
            )
          )
      )
    ).rejects.toBeInstanceOf(RedirectSignal);
    expect(unverifiedPreview.api.directoryLookups).toEqual([]);
    expect(unverifiedPreview.api.database.statements).toEqual([]);

    // 3. Deletion requested between calls -> renders deletion-pending notice.
    let deletionCall = 0;
    const deletionPreview = await openInstalledConsentPreview(own, {
      getSession: async () => {
        deletionCall += 1;
        return {
          user: {
            ...verifiedUser,
            deletionRequestedAt: deletionCall === 1 ? null : new Date(0),
          },
        };
      },
      administrator: true,
    });
    const deletionMarkup = await withPreviewFrontendSession(
      deletionPreview.session,
      new Request(`${deletionPreview.origin}/en-US/auth/consent`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          renderConsentPage(
            consentQuery({ scope: "administration offline_access" })
          )
        )
    );
    expect(noticeOf(deletionMarkup)).toBe("deletion-pending");
    expect(deletionPreview.api.directoryLookups).toEqual([]);
    expect(deletionPreview.api.database.statements).toEqual([]);

    expectNoLocalCalls();
  });

  test("isolates host client directory and grants across two installed preview deployments", async () => {
    const ownPreview = await openInstalledConsentPreview(own, {
      getSession: async (headers) =>
        headers.get("cookie") === sessionCookie ? { user: verifiedUser } : null,
      directory: {
        kind: "found",
        name: "Own Preview Agent",
        host: "own-agent.example",
      },
      administrator: true,
    });
    const siblingPreview = await openInstalledConsentPreview(sibling, {
      getSession: async (headers) =>
        headers.get("cookie") === otherSessionCookie
          ? { user: verifiedUser }
          : null,
      directory: {
        kind: "found",
        name: "Sibling Preview Agent",
        host: "sibling-agent.example",
      },
      administrator: false,
    });

    const [ownMarkup, siblingMarkup] = await Promise.all([
      withPreviewFrontendSession(
        ownPreview.session,
        new Request(`${ownPreview.origin}/en-US/auth/consent`),
        () =>
          withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
            renderConsentPage(
              consentQuery({
                scope: "reservations:read administration offline_access",
              })
            )
          )
      ),
      withPreviewFrontendSession(
        siblingPreview.session,
        new Request(`${siblingPreview.origin}/en-US/auth/consent`),
        () =>
          withRequestHeaders(new Headers({ cookie: otherSessionCookie }), () =>
            renderConsentPage(
              consentQuery({
                scope: "reservations:read administration offline_access",
              })
            )
          )
      ),
    ]);

    expect(attributeOf(ownMarkup, "data-client")).toBe("Own Preview Agent");
    expect(attributeOf(ownMarkup, "data-client-host")).toBe(
      "own-agent.example"
    );
    expect(attributeOf(ownMarkup, "data-administration")).toBe("true");

    expect(attributeOf(siblingMarkup, "data-client")).toBe(
      "Sibling Preview Agent"
    );
    expect(attributeOf(siblingMarkup, "data-client-host")).toBe(
      "sibling-agent.example"
    );
    expect(attributeOf(siblingMarkup, "data-administration")).toBe("false");
    expectNoLocalCalls();
  });

  test("fails closed as unavailable with no local fallback on host, scope, revision, HTTP, or missing-header failures", async () => {
    // 1. Host guard failure (worker host instead of api)
    const workerHost = await openInstalledConsentPreview(own, {
      getSession: async () => ({ user: verifiedUser }),
      hostRole: "tasks-worker",
      administrator: true,
    });
    expect(
      await withPreviewFrontendSession(
        workerHost.session,
        new Request(`${workerHost.origin}/en-US/auth/consent`),
        () =>
          withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
            readCustomerAgentConsentDecision({
              clientId: agentClientId,
              administration: true,
            })
          )
      )
    ).toEqual({ status: "unavailable" });
    expect(workerHost.api.directoryLookups).toEqual([]);
    expect(workerHost.api.database.statements).toEqual([]);

    // 2. Closed installed preview scope
    const midClosed = await openInstalledConsentPreview(own, {
      getSession: async () => ({ user: verifiedUser }),
    });
    await withPreviewFrontendSession(
      midClosed.session,
      new Request(`${midClosed.origin}/en-US/auth/consent`),
      async () => {
        await midClosed.close();
        expect(
          await withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
            readCustomerAgentConsentDecision({
              clientId: agentClientId,
              administration: true,
            })
          )
        ).toEqual({ status: "unavailable" });
      }
    );

    // 3. Escaped continuation after preview scope closes
    const escaped = await openInstalledConsentPreview(own, {
      getSession: async () => ({ user: verifiedUser }),
    });
    let runAfterScope: (() => Promise<unknown>) | undefined;
    await withPreviewFrontendSession(
      escaped.session,
      new Request(`${escaped.origin}/en-US/auth/consent`),
      async () => {
        const gate = Promise.withResolvers<void>();
        const pending = gate.promise.then(() =>
          withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
            readCustomerAgentConsentDecision({
              clientId: agentClientId,
              administration: false,
            })
          )
        );
        runAfterScope = () => {
          gate.resolve();
          return pending;
        };
      }
    );
    expect(await runAfterScope?.()).toEqual({ status: "unavailable" });

    // 4. Stale / mismatched revision header on the Account.agentConsent response
    const staleRevision = await openInstalledConsentPreview(own, {
      getSession: async () => ({ user: verifiedUser }),
    });
    let posts = 0;
    const realAnswer = staleRevision.world.provider.answer;
    staleRevision.world.provider.answer = async (request) => {
      const response = await realAnswer(request);
      if (request.method !== "POST") return response;
      posts += 1;
      if (posts < 2) return response;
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
    const staleMarkup = await withPreviewFrontendSession(
      staleRevision.session,
      new Request(`${staleRevision.origin}/en-US/auth/consent`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          renderConsentPage(consentQuery())
        )
    );
    expect(noticeOf(staleMarkup)).toBe("unavailable");

    // 5. HTTP 500 on Account.agentConsent after Account.agentSession succeeds
    const failingConsent = await openInstalledConsentPreview(own, {
      getSession: async () => ({ user: verifiedUser }),
    });
    let consentPosts = 0;
    const baseAnswer = failingConsent.world.provider.answer;
    failingConsent.world.provider.answer = (request) => {
      if (request.method === "POST") {
        consentPosts += 1;
        if (consentPosts >= 2) {
          return Promise.resolve(new Response("boom", { status: 500 }));
        }
      }
      return baseAnswer(request);
    };
    const failingMarkup = await withPreviewFrontendSession(
      failingConsent.session,
      new Request(`${failingConsent.origin}/en-US/auth/consent`),
      () =>
        withRequestHeaders(new Headers({ cookie: sessionCookie }), () =>
          renderConsentPage(consentQuery())
        )
    );
    expect(noticeOf(failingMarkup)).toBe("unavailable");

    // 6. Missing request headers inside installed preview
    const missingHeaders = await openInstalledConsentPreview(own, {
      getSession: async () => ({ user: verifiedUser }),
    });
    expect(
      await withPreviewFrontendSession(
        missingHeaders.session,
        new Request(`${missingHeaders.origin}/en-US/auth/consent`),
        () =>
          withRequestHeaders(
            () => Promise.reject(new Error("Synthetic missing headers")),
            () =>
              readCustomerAgentConsentDecision({
                clientId: agentClientId,
                administration: false,
              })
          )
      )
    ).toEqual({ status: "unavailable" });

    // 7. Missing session cookie directly on readCustomerAgentConsentDecision -> signed-out, no API call
    expect(
      await withPreviewFrontendSession(
        missingHeaders.session,
        new Request(`${missingHeaders.origin}/en-US/auth/consent`),
        () =>
          withRequestHeaders(new Headers(), () =>
            readCustomerAgentConsentDecision({
              clientId: agentClientId,
              administration: true,
            })
          )
      )
    ).toEqual({ status: "signed-out" });
    expect(missingHeaders.world.envelopes).toEqual([]);

    expectNoLocalCalls();
    const consentLogs = workspaceLogs
      .records()
      .filter((record) =>
        JSON.stringify(record).includes("customer_agent_consent_unavailable")
      );
    expect(consentLogs.length).toBeGreaterThanOrEqual(6);
    expect(JSON.stringify(consentLogs)).not.toContain(sessionCookie);
    expect(JSON.stringify(consentLogs)).not.toContain(verifiedUser.email);
  });
});
