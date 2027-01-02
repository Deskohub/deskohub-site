import "@/shared/testing/workspace-test-env";

import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { withAmbientEnv } from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import { inMemoryAdministrationActionLog } from "@deskohub/workspace-backend/shared/testing/administration-action-log-fixtures";
import { recordAdministratorAccess } from "@deskohub/workspace-backend/shared/testing/administration-rpc.test-utils";
import {
  backendRevisionHeader,
  previewGenerationHeader,
} from "@deskohub/workspace-cloud-run/preview-generation";
import {
  nameChangedRecord,
  reportChanged,
  reportVerdict,
} from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Cause, Effect, Layer, Predicate } from "effect";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { administrationHref } from "@/features/administration/administration-href";
import { m } from "@/features/administration/i18n";
import { administrationHeaders } from "@/features/administration/installed-administration.test-utils";
import { monitorWebsiteProviders } from "@/features/administration/website-providers.test-utils";
import { mockAdministratorAccess } from "@/features/administrators/server/administrator-access.test-utils";
import type { Locale } from "@/features/i18n";
import { originOf } from "@/shared/rpc/preview-cache-receiver.test-utils";
import {
  bootWorld,
  recordsFor,
} from "@/shared/rpc/preview-frontend-bootstrap.test-utils";
import { conflictingAmbientConfig } from "@/shared/rpc/preview-frontend-request.test-utils";
import { own, sibling } from "@/shared/rpc/preview-frontend-session.test-utils";
import { bindingFor } from "@/shared/rpc/preview-frontend-startup.test-utils";
import { pageOutcome } from "@/shared/testing/page-outcome.test-utils";
import {
  AdminCliUnavailable,
  CliApprovalUnavailable,
  installedApprovalRequestFixture,
  installedCliPreviews,
  installedOtherSessionFixture,
  installedOwnSessionFixture,
  syntheticAdminUser,
  syntheticApprovalRequestId,
  syntheticAuthCode,
  syntheticNoisyCookies,
  syntheticOtherAdminUser,
  syntheticOtherSessionCookie,
  syntheticOtherSessionId,
  syntheticOwnSessionId,
  syntheticSessionCookie,
  syntheticUnknownAuthCode,
} from "./installed-cli-access.test-utils";

const access = mockAdministratorAccess("installed-cli-access");

let currentLocale: Locale = "cs-CZ";
let connectionCalls = 0;
const revalidatedPaths: string[] = [];
const localServiceCalls: Array<{
  readonly method: string;
  readonly args: unknown[];
}> = [];
const localActionLog = inMemoryAdministrationActionLog();

const requestHeaders = administrationHeaders("/cs-CZ/admin/cli/sessions");

mock.module("server-only", () => ({}));
const nextServer = await import("next/server");
mock.module("next/server", () => ({
  ...nextServer,
  after: () => undefined,
  connection: async () => {
    connectionCalls += 1;
  },
}));
const nextHeaders = await import("next/headers");
mock.module("next/headers", () => ({
  ...nextHeaders,
  cookies: async () => ({ get: () => undefined, getAll: () => [] }),
  headers: requestHeaders.read,
}));
mock.module("next/root-params", () => ({
  locale: () => Promise.resolve(currentLocale),
}));
mock.module("@/features/i18n/server/revalidate-localized-path", () => ({
  revalidateLocalizedPath: (path: string) => {
    revalidatedPaths.push(path);
  },
}));

const expectNoWebsiteProviders = await monitorWebsiteProviders();

const { AdministrationActionLog } = await import(
  "@/features/admin-cli/administration-action-log.service"
);
const originalActionLogLive = AdministrationActionLog.Live;
AdministrationActionLog.Live = localActionLog.layer;

const { CliAuthentication } = await import("./cli-authentication.service");
const originalCliAuthLive = CliAuthentication.Live;
CliAuthentication.Live = Layer.mock(CliAuthentication, {
  inspectApproval: (code) =>
    Effect.sync(() => {
      localServiceCalls.push({ method: "inspectApproval", args: [code] });
      return installedApprovalRequestFixture;
    }),
  listSessions: (owner) =>
    Effect.sync(() => {
      localServiceCalls.push({ method: "listSessions", args: [owner] });
      return [installedOwnSessionFixture];
    }),
  approve: (input) =>
    Effect.gen(function* () {
      localServiceCalls.push({ method: "approve", args: [input] });
      yield* nameChangedRecord(installedApprovalRequestFixture.id);
      yield* reportVerdict("changed");
      return {
        ...installedApprovalRequestFixture,
        state: "approved" as const,
      };
    }),
  revoke: (input) =>
    Effect.gen(function* () {
      localServiceCalls.push({ method: "revoke", args: [input] });
      yield* reportChanged(true);
      return true;
    }),
  renameSession: (input) =>
    Effect.gen(function* () {
      localServiceCalls.push({ method: "renameSession", args: [input] });
      yield* reportChanged(true);
      return true;
    }),
});

const { loadCliAuthenticationApproval, loadCliSessions } = await import(
  "./page-data.server"
);
const { approveCliAuthentication, renameCliSession, revokeCliSession } =
  await import("./actions");

const {
  openBootSession,
  openInstalledCliPreview,
  runInInstalledPreview,
  expectLogsExcludeCredentials,
} = installedCliPreviews(requestHeaders, recordAdministratorAccess);

afterAll(() => {
  AdministrationActionLog.Live = originalActionLogLive;
  CliAuthentication.Live = originalCliAuthLive;
});

const sessionsPath = administrationHref("/[locale]/admin/cli/sessions");
const adminAccountId = customerAccountIdSchema.make(syntheticAdminUser.id);
const otherAdminAccountId = customerAccountIdSchema.make(
  syntheticOtherAdminUser.id
);

const toFormData = (values: Record<string, string>) => {
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) {
    data.set(key, value);
  }
  return data;
};

const redirectLocation = async (invoke: () => Promise<unknown>) => {
  const outcome = await pageOutcome(invoke);
  expect(outcome.kind).toBe("redirect");
  return outcome.kind === "redirect" ? outcome.location : "";
};

const expectFailedClosed = async <A>(load: () => Promise<A>) => {
  const error = await load().then(
    () => undefined,
    (cause: unknown) => cause
  );
  expect(error).toBeDefined();
  const digest = Predicate.hasProperty(error, "digest")
    ? error.digest
    : undefined;
  expect(digest).not.toBe("NEXT_HTTP_ERROR_FALLBACK;404");
  expect(
    Predicate.isString(digest) && digest.startsWith("NEXT_REDIRECT;")
  ).toBe(false);
};

const expectNoLocalExecution = () => {
  expect(access.reads()).toBe(0);
  expectNoWebsiteProviders();
  expect(localServiceCalls).toEqual([]);
  expect(localActionLog.actions()).toEqual([]);
};

beforeEach(() => {
  access.reset();
  currentLocale = "cs-CZ";
  connectionCalls = 0;
  revalidatedPaths.length = 0;
  localServiceCalls.length = 0;
  localActionLog.reset();
});

describe("installed preview CLI approval and session reads", () => {
  test("routes approval and session loads over the paired API with allowlisted cookie, per-request grant check, ownership scoping, and zero local execution", async () => {
    access.set("signed-out");
    const preview = await openInstalledCliPreview(own, {
      getSession: async (headers) => {
        if (headers.get("cookie") === syntheticSessionCookie) {
          return { user: syntheticAdminUser };
        }
        if (headers.get("cookie") === syntheticOtherSessionCookie) {
          return { user: syntheticOtherAdminUser };
        }
        return null;
      },
      hasGrant: (lookup) =>
        Effect.succeed(
          lookup.role === "administrator" &&
            (lookup.accountId === syntheticAdminUser.id ||
              lookup.accountId === syntheticOtherAdminUser.id)
        ),
    });

    const ownHeaders = new Headers({
      cookie: syntheticNoisyCookies,
      "x-deskohub-administration-path": "/cs-CZ/admin/cli/sessions",
    });
    const otherHeaders = new Headers({
      cookie: syntheticOtherSessionCookie,
      "x-deskohub-administration-path": "/en-US/admin/cli/sessions",
    });

    const results = await withAmbientEnv(
      { WORKSPACE_ADMIN_TRANSPORT: "local" },
      async () => {
        const ownResults = await runInInstalledPreview(
          preview,
          ownHeaders,
          async () => ({
            approval: await loadCliAuthenticationApproval(syntheticAuthCode),
            unknownApproval: await loadCliAuthenticationApproval(
              syntheticUnknownAuthCode
            ),
            malformedApproval:
              await loadCliAuthenticationApproval("not-a-valid-code"),
            missingApproval: await loadCliAuthenticationApproval(undefined),
            sessions: await loadCliSessions(),
          })
        );
        currentLocale = "en-US";
        const otherSessions = await runInInstalledPreview(
          preview,
          otherHeaders,
          () => loadCliSessions(),
          "/en-US/admin/cli/sessions"
        );
        return { ...ownResults, otherSessions };
      }
    );

    expect(results.approval).toEqual({
      administratorEmail: syntheticAdminUser.email,
      request: installedApprovalRequestFixture,
    });
    expect(results.approval?.request?.cliVersion).toBe("1.43.0");
    expect(results.approval?.request?.buildTarget).toBe("linux-arm64");
    expect(results.unknownApproval).toEqual({
      administratorEmail: syntheticAdminUser.email,
      request: null,
    });
    expect(results.malformedApproval).toBeNull();
    expect(results.missingApproval).toBeNull();
    expect(results.sessions).toEqual({
      administratorEmail: syntheticAdminUser.email,
      sessions: [installedOwnSessionFixture],
    });
    expect(results.otherSessions).toEqual({
      administratorEmail: syntheticOtherAdminUser.email,
      sessions: [installedOtherSessionFixture],
    });

    expect(connectionCalls).toBe(6);
    expect(preview.api.actionLog.actions()).toEqual([]);
    expect(preview.api.forwardedCookies).toEqual([
      syntheticSessionCookie,
      syntheticSessionCookie,
      syntheticSessionCookie,
      syntheticSessionCookie,
      syntheticSessionCookie,
      syntheticOtherSessionCookie,
    ]);
    expect(
      preview.api.sessionQueries.every(
        (query) =>
          query.disableRefresh === true && query.disableCookieCache === true
      )
    ).toBe(true);
    expect(preview.api.grantLookups).toEqual([
      { accountId: adminAccountId, role: "administrator" },
      { accountId: adminAccountId, role: "administrator" },
      { accountId: adminAccountId, role: "administrator" },
      { accountId: adminAccountId, role: "administrator" },
      { accountId: adminAccountId, role: "administrator" },
      { accountId: otherAdminAccountId, role: "administrator" },
    ]);
    // Malformed/missing codes authenticate on the API without invoking describeApproval.
    expect(preview.api.handlerCalls).toEqual([
      {
        rpc: "AdminCli.describeApproval",
        locale: "cs-CZ",
        actorAccountId: syntheticAdminUser.id,
        actorEmail: syntheticAdminUser.email,
        payload: { code: syntheticAuthCode },
      },
      {
        rpc: "AdminCli.describeApproval",
        locale: "cs-CZ",
        actorAccountId: syntheticAdminUser.id,
        actorEmail: syntheticAdminUser.email,
        payload: { code: syntheticUnknownAuthCode },
      },
      {
        rpc: "AdminCli.listSessions",
        locale: "cs-CZ",
        actorAccountId: syntheticAdminUser.id,
        actorEmail: syntheticAdminUser.email,
        payload: undefined,
      },
      {
        rpc: "AdminCli.listSessions",
        locale: "cs-CZ",
        actorAccountId: syntheticAdminUser.id,
        actorEmail: syntheticAdminUser.email,
        payload: undefined,
      },
      {
        rpc: "AdminCli.listSessions",
        locale: "cs-CZ",
        actorAccountId: syntheticAdminUser.id,
        actorEmail: syntheticAdminUser.email,
        payload: undefined,
      },
      {
        rpc: "AdminCli.listSessions",
        locale: "en-US",
        actorAccountId: syntheticOtherAdminUser.id,
        actorEmail: syntheticOtherAdminUser.email,
        payload: undefined,
      },
    ]);
    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });

  test("redirects signed-out and unverified callers to sign-in on approval (including malformed codes) and session loads", async () => {
    access.set("administrator");
    const preview = await openInstalledCliPreview(own, {
      getSession: async (headers) =>
        headers.get("cookie") === syntheticSessionCookie
          ? { user: { ...syntheticAdminUser, emailVerified: false } }
          : null,
      hasGrant: () => Effect.succeed(true),
    });

    const cases: ReadonlyArray<
      readonly [string, () => Promise<unknown>, string]
    > = [
      [
        "/cs-CZ/admin/cli/authenticate",
        () => loadCliAuthenticationApproval(syntheticAuthCode),
        `/cs-CZ/auth/sign-in?returnTo=${encodeURIComponent("/cs-CZ/admin/cli/authenticate")}`,
      ],
      [
        "/en-US/admin/cli/authenticate",
        () => loadCliAuthenticationApproval("malformed-code"),
        `/en-US/auth/sign-in?returnTo=${encodeURIComponent("/en-US/admin/cli/authenticate")}`,
      ],
      [
        "/cs-CZ/admin/cli/sessions",
        () => loadCliSessions(),
        `/cs-CZ/auth/sign-in?returnTo=${encodeURIComponent("/cs-CZ/admin/cli/sessions")}`,
      ],
    ];

    for (const cookie of [undefined, syntheticSessionCookie]) {
      for (const [path, load, expectedLocation] of cases) {
        const headers = new Headers({
          "x-deskohub-administration-path": path,
        });
        if (cookie) {
          headers.set("cookie", cookie);
        }
        expect(
          await runInInstalledPreview(
            preview,
            headers,
            () => pageOutcome(load),
            path
          )
        ).toEqual({
          kind: "redirect",
          location: expectedLocation,
        });
      }
    }

    expect(preview.api.handlerCalls).toEqual([]);
    expect(preview.api.grantLookups).toEqual([]);
    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });

  test("answers 404 for non-administrators, pending-deletion accounts, and review accounts on all reads including malformed codes", async () => {
    access.set("administrator");
    const headers = new Headers({
      cookie: syntheticSessionCookie,
      "x-deskohub-administration-path": "/cs-CZ/admin/cli/sessions",
    });

    const nonAdmin = await openInstalledCliPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(false),
    });
    const pendingDeletion = await openInstalledCliPreview(own, {
      getSession: async () => ({
        user: { ...syntheticAdminUser, deletionRequestedAt: new Date(0) },
      }),
      hasGrant: () => Effect.succeed(true),
    });
    const reviewAccount = await openInstalledCliPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(true),
      review: true,
    });

    const reads: ReadonlyArray<() => Promise<unknown>> = [
      () => loadCliAuthenticationApproval(syntheticAuthCode),
      () => loadCliAuthenticationApproval("malformed-code"),
      () => loadCliSessions(),
    ];

    for (const preview of [nonAdmin, pendingDeletion, reviewAccount]) {
      for (const load of reads) {
        expect(
          await runInInstalledPreview(preview, headers, () => pageOutcome(load))
        ).toEqual({ kind: "not-found" });
      }
      expect(preview.api.handlerCalls).toEqual([]);
    }

    expect(nonAdmin.api.grantLookups).toHaveLength(reads.length);
    expect(pendingDeletion.api.grantLookups).toEqual([]);
    expect(reviewAccount.api.grantLookups).toEqual([]);
    expectNoLocalExecution();
  });

  test("isolates sibling previews and enforces grant revocation on the very next read", async () => {
    let ownGranted = true;
    const siblingRequest = {
      ...installedApprovalRequestFixture,
      clientName: "Sibling Preview CLI",
    };
    const ownPreview = await openInstalledCliPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(ownGranted),
    });
    const siblingPreview = await openInstalledCliPreview(sibling, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(true),
      describeApproval: (_payload, actor) =>
        Effect.succeed({
          administratorEmail: actor.email,
          request: siblingRequest,
        }),
    });

    const headers = new Headers({
      cookie: syntheticSessionCookie,
      "x-deskohub-administration-path": "/cs-CZ/admin/cli/authenticate",
    });

    const [ownApproval, siblingApproval] = await Promise.all([
      runInInstalledPreview(ownPreview, headers, () =>
        loadCliAuthenticationApproval(syntheticAuthCode)
      ),
      runInInstalledPreview(siblingPreview, headers, () =>
        loadCliAuthenticationApproval(syntheticAuthCode)
      ),
    ]);

    expect(ownApproval?.request?.clientName).toBe("Synthetic Preview CLI");
    expect(siblingApproval?.request?.clientName).toBe("Sibling Preview CLI");

    ownGranted = false;
    expect(
      await runInInstalledPreview(ownPreview, headers, () =>
        pageOutcome(() => loadCliAuthenticationApproval(syntheticAuthCode))
      )
    ).toEqual({ kind: "not-found" });
    expect(
      await runInInstalledPreview(ownPreview, headers, () =>
        pageOutcome(() => loadCliSessions())
      )
    ).toEqual({ kind: "not-found" });
    expectNoLocalExecution();
  });

  test("fails closed on backend unavailability, grant lookup errors, tampered headers, unsupported API, closed preview, and escaped callbacks", async () => {
    access.set("administrator");
    const headers = new Headers({
      cookie: syntheticSessionCookie,
      "x-deskohub-administration-path": "/cs-CZ/admin/cli/sessions",
    });

    const unavailable = await openInstalledCliPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      describeApproval: () => Effect.fail(new AdminCliUnavailable()),
      listSessions: () => Effect.fail(new AdminCliUnavailable()),
    });
    const grantFails = await openInstalledCliPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () =>
        Effect.fail(
          new EffectDrizzleQueryError({
            query: "select 1",
            params: [],
            cause: Cause.fail(new Error("Synthetic grant lookup failure")),
          })
        ),
    });
    const tampered = await openInstalledCliPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
    });
    const baseAnswer = tampered.world.provider.answer;
    tampered.world.provider.answer = async (request) => {
      const response = await baseAnswer(request);
      if (request.method !== "POST") return response;
      const nextHeaders = new Headers(response.headers);
      nextHeaders.set(backendRevisionHeader, "0".repeat(40));
      nextHeaders.set(
        previewGenerationHeader,
        response.headers.get(previewGenerationHeader) ?? ""
      );
      return new Response(response.body, {
        status: response.status,
        headers: nextHeaders,
      });
    };

    const reads: ReadonlyArray<() => Promise<unknown>> = [
      () => loadCliAuthenticationApproval(syntheticAuthCode),
      () => loadCliAuthenticationApproval("malformed-code"),
      () => loadCliSessions(),
    ];

    for (const preview of [unavailable, grantFails, tampered]) {
      for (const load of reads) {
        await expectFailedClosed(() =>
          runInInstalledPreview(preview, headers, load)
        );
      }
    }

    // Paired API lacking AdminCli RPCs fails closed even without a session cookie.
    const records = recordsFor(bindingFor(own));
    const bareWorld = bootWorld(own, records);
    const { session: bareSession } = await openBootSession(
      bareWorld,
      bareWorld.dependencies,
      conflictingAmbientConfig
    );
    await expectFailedClosed(() =>
      runInInstalledPreview(
        { session: bareSession, origin: originOf(own) },
        new Headers({
          "x-deskohub-administration-path": "/cs-CZ/admin/cli/sessions",
        }),
        () => loadCliSessions()
      )
    );

    // Closed preview and escaped callback refuse without sending RPCs or falling back locally.
    const closing = await openInstalledCliPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
    });
    let lateRun: (() => Promise<void>) | undefined;
    await runInInstalledPreview(closing, headers, async () => {
      await closing.close();
      for (const load of reads) {
        await expectFailedClosed(load);
      }
      const gate = Promise.withResolvers<void>();
      const pending = gate.promise.then(async () => {
        await expectFailedClosed(() => loadCliSessions());
      });
      lateRun = () => {
        gate.resolve();
        return pending;
      };
    });
    await lateRun?.();
    expect(closing.world.envelopes).toEqual([]);
    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });
});

describe("installed preview CLI approval and session actions", () => {
  test("executes approve, revoke, and rename over the paired API with ownership enforcement, localized copy, revalidation, remote audit, and zero local writes", async () => {
    access.set("signed-out");
    const preview = await openInstalledCliPreview(own, {
      getSession: async (headers) =>
        headers.get("cookie") === syntheticSessionCookie
          ? { user: syntheticAdminUser }
          : null,
      hasGrant: () => Effect.succeed(true),
    });

    const csHeaders = new Headers({
      cookie: syntheticNoisyCookies,
      referer: `${preview.origin}/cs-CZ/admin/cli/sessions`,
    });
    const enHeaders = new Headers({
      cookie: syntheticSessionCookie,
      referer: `${preview.origin}/en-US/admin/cli/sessions`,
    });

    const results = await withAmbientEnv(
      { WORKSPACE_ADMIN_TRANSPORT: "local" },
      async () => {
        const csOutcome = await runInInstalledPreview(
          preview,
          csHeaders,
          async () => ({
            approvedDuration: await redirectLocation(() =>
              approveCliAuthentication(
                toFormData({
                  code: syntheticAuthCode,
                  lifetimeAmount: "2",
                  lifetimeUnit: "weeks",
                })
              )
            ),
            approvedNever: await redirectLocation(() =>
              approveCliAuthentication(
                toFormData({
                  code: syntheticAuthCode,
                  neverExpire: "on",
                })
              )
            ),
            revokedOwn: await redirectLocation(() =>
              revokeCliSession(toFormData({ sessionId: syntheticOwnSessionId }))
            ),
            revokedForeign: await redirectLocation(() =>
              revokeCliSession(
                toFormData({ sessionId: syntheticOtherSessionId })
              )
            ),
            renamedOwnCs: await renameCliSession({
              sessionId: syntheticOwnSessionId,
              clientName: "Kancelářský Mac",
            }),
            renamedForeignCs: await renameCliSession({
              sessionId: syntheticOtherSessionId,
              clientName: "Foreign Laptop",
            }),
          })
        );
        const enOutcome = await runInInstalledPreview(
          preview,
          enHeaders,
          async () => ({
            renamedOwnEn: await renameCliSession({
              sessionId: syntheticOwnSessionId,
              clientName: "Office Mac",
            }),
            renamedForeignEn: await renameCliSession({
              sessionId: syntheticOtherSessionId,
              clientName: "Foreign Laptop",
            }),
          }),
          "/en-US/admin/cli/sessions"
        );
        return { ...csOutcome, ...enOutcome };
      }
    );

    const approvedDurationUrl = new URL(
      results.approvedDuration,
      preview.origin
    );
    expect(approvedDurationUrl.pathname).toBe("/cs-CZ/admin/cli/authenticate");
    expect(approvedDurationUrl.searchParams.get("result")).toBe("approved");
    expect(approvedDurationUrl.searchParams.get("code")).toBe(
      syntheticAuthCode
    );

    const approvedNeverUrl = new URL(results.approvedNever, preview.origin);
    expect(approvedNeverUrl.pathname).toBe("/cs-CZ/admin/cli/authenticate");
    expect(approvedNeverUrl.searchParams.get("result")).toBe("approved");

    expect(results.revokedOwn).toBe("/cs-CZ/admin/cli/sessions?result=revoked");
    expect(results.revokedForeign).toBe(
      "/cs-CZ/admin/cli/sessions?result=unchanged"
    );

    expect(results.renamedOwnCs).toEqual({
      data: { notice: m.adminCliRenameSaved({}, { locale: "cs-CZ" }) },
    });
    expect(results.renamedForeignCs).toEqual({
      serverError: m.adminCliRenameSessionMissing({}, { locale: "cs-CZ" }),
    });
    expect(results.renamedOwnEn).toEqual({
      data: { notice: m.adminCliRenameSaved({}, { locale: "en-US" }) },
    });
    expect(results.renamedForeignEn).toEqual({
      serverError: m.adminCliRenameSessionMissing({}, { locale: "en-US" }),
    });

    // Revoke (own + foreign) and successful renames (cs + en) revalidate once each; missing renames do not.
    expect(revalidatedPaths).toEqual([
      sessionsPath,
      sessionsPath,
      sessionsPath,
      sessionsPath,
    ]);

    expect(preview.api.handlerCalls).toEqual([
      {
        rpc: "AdminCli.approveAuthentication",
        locale: "cs-CZ",
        actorAccountId: syntheticAdminUser.id,
        actorEmail: syntheticAdminUser.email,
        payload: {
          code: syntheticAuthCode,
          sessionLifetime: { _tag: "Duration", amount: 2, unit: "weeks" },
        },
      },
      {
        rpc: "AdminCli.approveAuthentication",
        locale: "cs-CZ",
        actorAccountId: syntheticAdminUser.id,
        actorEmail: syntheticAdminUser.email,
        payload: {
          code: syntheticAuthCode,
          sessionLifetime: { _tag: "Never" },
        },
      },
      {
        rpc: "AdminCli.revokeSession",
        locale: "cs-CZ",
        actorAccountId: syntheticAdminUser.id,
        actorEmail: syntheticAdminUser.email,
        payload: { sessionId: syntheticOwnSessionId },
      },
      {
        rpc: "AdminCli.revokeSession",
        locale: "cs-CZ",
        actorAccountId: syntheticAdminUser.id,
        actorEmail: syntheticAdminUser.email,
        payload: { sessionId: syntheticOtherSessionId },
      },
      {
        rpc: "AdminCli.renameSession",
        locale: "cs-CZ",
        actorAccountId: syntheticAdminUser.id,
        actorEmail: syntheticAdminUser.email,
        payload: {
          sessionId: syntheticOwnSessionId,
          clientName: "Kancelářský Mac",
        },
      },
      {
        rpc: "AdminCli.renameSession",
        locale: "cs-CZ",
        actorAccountId: syntheticAdminUser.id,
        actorEmail: syntheticAdminUser.email,
        payload: {
          sessionId: syntheticOtherSessionId,
          clientName: "Foreign Laptop",
        },
      },
      {
        rpc: "AdminCli.renameSession",
        locale: "en-US",
        actorAccountId: syntheticAdminUser.id,
        actorEmail: syntheticAdminUser.email,
        payload: {
          sessionId: syntheticOwnSessionId,
          clientName: "Office Mac",
        },
      },
      {
        rpc: "AdminCli.renameSession",
        locale: "en-US",
        actorAccountId: syntheticAdminUser.id,
        actorEmail: syntheticAdminUser.email,
        payload: {
          sessionId: syntheticOtherSessionId,
          clientName: "Foreign Laptop",
        },
      },
    ]);

    expect(
      preview.api.actionLog
        .actions()
        .map(({ operation, changedRecordId, caller, end }) => ({
          operation,
          changedRecordId,
          actorAccountId: caller.actor.accountId,
          channel: caller.channel._tag,
          outcome: end?.outcome,
        }))
    ).toEqual([
      {
        operation: "AdminCli.approveAuthentication",
        changedRecordId: syntheticApprovalRequestId,
        actorAccountId: adminAccountId,
        channel: "AdminUi",
        outcome: "succeeded",
      },
      {
        operation: "AdminCli.approveAuthentication",
        changedRecordId: syntheticApprovalRequestId,
        actorAccountId: adminAccountId,
        channel: "AdminUi",
        outcome: "succeeded",
      },
      {
        operation: "administration.revokeSession",
        changedRecordId: syntheticOwnSessionId,
        actorAccountId: adminAccountId,
        channel: "AdminUi",
        outcome: "succeeded",
      },
      {
        operation: "administration.revokeSession",
        changedRecordId: syntheticOtherSessionId,
        actorAccountId: adminAccountId,
        channel: "AdminUi",
        outcome: "replayed",
      },
      {
        operation: "administration.renameSession",
        changedRecordId: syntheticOwnSessionId,
        actorAccountId: adminAccountId,
        channel: "AdminUi",
        outcome: "succeeded",
      },
      {
        operation: "administration.renameSession",
        changedRecordId: syntheticOtherSessionId,
        actorAccountId: adminAccountId,
        channel: "AdminUi",
        outcome: "replayed",
      },
      {
        operation: "administration.renameSession",
        changedRecordId: syntheticOwnSessionId,
        actorAccountId: adminAccountId,
        channel: "AdminUi",
        outcome: "succeeded",
      },
      {
        operation: "administration.renameSession",
        changedRecordId: syntheticOtherSessionId,
        actorAccountId: adminAccountId,
        channel: "AdminUi",
        outcome: "replayed",
      },
    ]);

    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });

  test("validates literal fields strictly before calling the paired API and preserves domain failure results without revalidation", async () => {
    const preview = await openInstalledCliPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(true),
      approveAuthentication: () =>
        Effect.fail(
          new CliApprovalUnavailable({
            message: "This authentication request is invalid or has expired.",
          })
        ),
      revokeSession: () => Effect.fail(new AdminCliUnavailable()),
      renameSession: () => Effect.fail(new AdminCliUnavailable()),
    });

    const headers = new Headers({
      cookie: syntheticSessionCookie,
      referer: `${preview.origin}/en-US/admin/cli/sessions`,
    });

    await runInInstalledPreview(
      preview,
      headers,
      async () => {
        const invalidApprovalForms: ReadonlyArray<Record<string, string>> = [
          { code: "malformed", neverExpire: "on" },
          { code: syntheticAuthCode },
          {
            code: syntheticAuthCode,
            lifetimeAmount: "0",
            lifetimeUnit: "days",
          },
          {
            code: syntheticAuthCode,
            lifetimeAmount: "1.5",
            lifetimeUnit: "days",
          },
          {
            code: syntheticAuthCode,
            lifetimeAmount: "1000",
            lifetimeUnit: "days",
          },
          {
            code: syntheticAuthCode,
            lifetimeAmount: "3",
            lifetimeUnit: "decades",
          },
        ];

        for (const fields of invalidApprovalForms) {
          const location = await redirectLocation(() =>
            approveCliAuthentication(toFormData(fields))
          );
          expect(
            new URL(location, preview.origin).searchParams.get("result")
          ).toBe("error");
        }

        expect(
          await redirectLocation(() =>
            revokeCliSession(toFormData({ sessionId: "not-a-uuid" }))
          )
        ).toBe("/en-US/admin/cli/sessions?result=unchanged");

        expect(
          await renameCliSession({
            sessionId: syntheticOwnSessionId,
            clientName: "   ",
          })
        ).toHaveProperty("validationErrors");
        expect(
          await renameCliSession({
            sessionId: syntheticOwnSessionId,
            clientName: "x".repeat(81),
          })
        ).toHaveProperty("validationErrors");
        const unexpectedField = {
          sessionId: syntheticOwnSessionId,
          clientName: "Valid Name",
          extra: true,
        };
        expect(await renameCliSession(unexpectedField)).toHaveProperty(
          "validationErrors"
        );

        // Zero RPCs sent for invalid inputs.
        expect(preview.api.handlerCalls).toEqual([]);

        // Valid inputs reach the API and preserve failure outcomes.
        const rejectedApproval = await redirectLocation(() =>
          approveCliAuthentication(
            toFormData({
              code: syntheticAuthCode,
              lifetimeAmount: "2",
              lifetimeUnit: "days",
            })
          )
        );
        expect(
          new URL(rejectedApproval, preview.origin).searchParams.get("result")
        ).toBe("error");

        expect(
          await redirectLocation(() =>
            revokeCliSession(toFormData({ sessionId: syntheticOwnSessionId }))
          )
        ).toBe("/en-US/admin/cli/sessions?result=unchanged");

        expect(
          await renameCliSession({
            sessionId: syntheticOwnSessionId,
            clientName: "Office Mac",
          })
        ).toEqual({
          serverError: m.adminCliRenameFailed({}, { locale: "en-US" }),
        });
      },
      "/en-US/admin/cli/sessions"
    );

    expect(preview.api.handlerCalls).toHaveLength(3);
    expect(revalidatedPaths).toEqual([]);
    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });

  test("refuses signed-out, unverified, non-admin, pending-deletion, and review callers on all actions without local fallback or revalidation", async () => {
    access.set("administrator");
    const signedOut = await openInstalledCliPreview(own, {
      getSession: async () => null,
    });
    const unverified = await openInstalledCliPreview(own, {
      getSession: async () => ({
        user: { ...syntheticAdminUser, emailVerified: false },
      }),
    });
    const nonAdmin = await openInstalledCliPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(false),
    });
    const pendingDeletion = await openInstalledCliPreview(own, {
      getSession: async () => ({
        user: { ...syntheticAdminUser, deletionRequestedAt: new Date(0) },
      }),
    });
    const reviewAccount = await openInstalledCliPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      review: true,
    });
    const scenarios = [
      signedOut,
      unverified,
      nonAdmin,
      pendingDeletion,
      reviewAccount,
    ];

    for (const preview of scenarios) {
      const headers = new Headers({
        cookie: syntheticSessionCookie,
        referer: `${preview.origin}/en-US/admin/cli/sessions`,
      });
      await runInInstalledPreview(
        preview,
        headers,
        async () => {
          const approveLocation = await redirectLocation(() =>
            approveCliAuthentication(
              toFormData({ code: syntheticAuthCode, neverExpire: "on" })
            )
          );
          const approveUrl = new URL(approveLocation, preview.origin);
          expect(approveUrl.pathname).toBe("/en-US/admin/cli/authenticate");
          expect(approveUrl.searchParams.get("result")).toBe("error");

          expect(
            await redirectLocation(() =>
              revokeCliSession(toFormData({ sessionId: syntheticOwnSessionId }))
            )
          ).toBe("/en-US/admin/cli/sessions?result=unchanged");

          expect(
            await renameCliSession({
              sessionId: syntheticOwnSessionId,
              clientName: "Office Mac",
            })
          ).toEqual({
            serverError: m.adminCliRenameFailed({}, { locale: "en-US" }),
          });
        },
        "/en-US/admin/cli/sessions"
      );
      expect(preview.api.handlerCalls).toEqual([]);
      expect(preview.api.actionLog.actions()).toEqual([]);
      expect(preview.api.sessionQueries).toHaveLength(3);
    }

    expect(nonAdmin.api.grantLookups).toHaveLength(3);
    expect(signedOut.api.grantLookups).toEqual([]);
    expect(unverified.api.grantLookups).toEqual([]);
    expect(pendingDeletion.api.grantLookups).toEqual([]);
    expect(reviewAccount.api.grantLookups).toEqual([]);

    expect(revalidatedPaths).toEqual([]);
    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });

  test("isolates sibling previews, checks current grant per request, never retries failed mutations, and refuses closed previews", async () => {
    let ownGranted = true;
    const ownPreview = await openInstalledCliPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(ownGranted),
    });
    const siblingPreview = await openInstalledCliPreview(sibling, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(false),
    });

    const ownHeaders = new Headers({
      cookie: syntheticSessionCookie,
      referer: `${ownPreview.origin}/en-US/admin/cli/sessions`,
    });
    const siblingHeaders = new Headers({
      cookie: syntheticSessionCookie,
      referer: `${siblingPreview.origin}/en-US/admin/cli/sessions`,
    });

    const [ownRename, siblingRename] = await Promise.all([
      runInInstalledPreview(ownPreview, ownHeaders, () =>
        renameCliSession({
          sessionId: syntheticOwnSessionId,
          clientName: "Own Laptop",
        })
      ),
      runInInstalledPreview(siblingPreview, siblingHeaders, () =>
        renameCliSession({
          sessionId: syntheticOwnSessionId,
          clientName: "Sibling Laptop",
        })
      ),
    ]);
    expect(ownRename).toHaveProperty("data");
    expect(siblingRename).toEqual({
      serverError: m.adminCliRenameFailed({}, { locale: "en-US" }),
    });
    expect(siblingPreview.api.handlerCalls).toEqual([]);

    // Revoking the grant takes effect immediately on the next action.
    ownGranted = false;
    expect(
      await runInInstalledPreview(ownPreview, ownHeaders, () =>
        renameCliSession({
          sessionId: syntheticOwnSessionId,
          clientName: "After Revoke",
        })
      )
    ).toEqual({
      serverError: m.adminCliRenameFailed({}, { locale: "en-US" }),
    });

    // Failed mutations never retry (HTTP 500, HTTP 401, tampered revision header, unavailable).
    for (const mode of [
      "http-500",
      "http-401",
      "tampered",
      "unavailable",
    ] as const) {
      const failing = await openInstalledCliPreview(own, {
        getSession: async () => ({ user: syntheticAdminUser }),
        approveAuthentication: () => Effect.fail(new AdminCliUnavailable()),
        revokeSession: () => Effect.fail(new AdminCliUnavailable()),
        renameSession: () => Effect.fail(new AdminCliUnavailable()),
      });
      const cliPosts: string[] = [];
      const base = failing.world.provider.answer;
      failing.world.provider.answer = async (request) => {
        if (request.method !== "POST") return base(request);
        const body = await request.clone().text();
        if (body.includes("AdminCli.")) {
          cliPosts.push(body);
        }
        if (mode === "http-500") return new Response("err", { status: 500 });
        if (mode === "http-401") return new Response("unauth", { status: 401 });
        const response = await base(request);
        if (mode === "tampered") {
          const nextHeaders = new Headers(response.headers);
          nextHeaders.set(backendRevisionHeader, "0".repeat(40));
          nextHeaders.set(
            previewGenerationHeader,
            response.headers.get(previewGenerationHeader) ?? ""
          );
          return new Response(response.body, {
            status: response.status,
            headers: nextHeaders,
          });
        }
        return response;
      };
      const headers = new Headers({
        cookie: syntheticSessionCookie,
        referer: `${failing.origin}/en-US/admin/cli/sessions`,
      });
      await runInInstalledPreview(
        failing,
        headers,
        async () => {
          expect(
            new URL(
              await redirectLocation(() =>
                approveCliAuthentication(
                  toFormData({ code: syntheticAuthCode, neverExpire: "on" })
                )
              ),
              failing.origin
            ).searchParams.get("result")
          ).toBe("error");
          expect(
            await redirectLocation(() =>
              revokeCliSession(toFormData({ sessionId: syntheticOwnSessionId }))
            )
          ).toBe("/en-US/admin/cli/sessions?result=unchanged");
          expect(
            await renameCliSession({
              sessionId: syntheticOwnSessionId,
              clientName: "Office Mac",
            })
          ).toEqual({
            serverError: m.adminCliRenameFailed({}, { locale: "en-US" }),
          });
        },
        "/en-US/admin/cli/sessions"
      );
      expect(cliPosts).toHaveLength(3);
    }

    // Closed preview sends zero RPCs and never falls back locally.
    const closing = await openInstalledCliPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
    });
    await runInInstalledPreview(
      closing,
      new Headers({
        cookie: syntheticSessionCookie,
        referer: `${closing.origin}/en-US/admin/cli/sessions`,
      }),
      async () => {
        await closing.close();
        expect(
          new URL(
            await redirectLocation(() =>
              approveCliAuthentication(
                toFormData({ code: syntheticAuthCode, neverExpire: "on" })
              )
            ),
            closing.origin
          ).searchParams.get("result")
        ).toBe("error");
        expect(
          await redirectLocation(() =>
            revokeCliSession(toFormData({ sessionId: syntheticOwnSessionId }))
          )
        ).toBe("/en-US/admin/cli/sessions?result=unchanged");
        expect(
          await renameCliSession({
            sessionId: syntheticOwnSessionId,
            clientName: "Office Mac",
          })
        ).toEqual({
          serverError: m.adminCliRenameFailed({}, { locale: "en-US" }),
        });
      },
      "/en-US/admin/cli/sessions"
    );
    expect(closing.world.envelopes).toEqual([]);
    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });
});

describe("ordinary local CLI path outside installed previews", () => {
  test("continues to run local reads, actions, authorization, and single local audit recording", async () => {
    const headers = new Headers({
      referer: "https://deskohub.test/en-US/admin/cli/sessions",
      "x-deskohub-administration-path": "/en-US/admin/cli/sessions",
    });

    await requestHeaders.run(headers, async () => {
      const approval = await loadCliAuthenticationApproval(syntheticAuthCode);
      expect(approval).toEqual({
        administratorEmail: access.administrator.email,
        request: installedApprovalRequestFixture,
      });
      expect(await loadCliAuthenticationApproval("not-a-code")).toBeNull();
      const sessions = await loadCliSessions();
      expect(sessions).toEqual({
        administratorEmail: access.administrator.email,
        sessions: [installedOwnSessionFixture],
      });

      expect(
        new URL(
          await redirectLocation(() =>
            approveCliAuthentication(
              toFormData({ code: syntheticAuthCode, neverExpire: "on" })
            )
          ),
          "https://deskohub.test"
        ).searchParams.get("result")
      ).toBe("approved");

      expect(
        await redirectLocation(() =>
          revokeCliSession(toFormData({ sessionId: syntheticOwnSessionId }))
        )
      ).toBe("/en-US/admin/cli/sessions?result=revoked");

      expect(
        await renameCliSession({
          sessionId: syntheticOwnSessionId,
          clientName: "Local Laptop",
        })
      ).toEqual({
        data: { notice: m.adminCliRenameSaved({}, { locale: "en-US" }) },
      });

      // Unauthorized visitor still rejected locally.
      access.set("not-administrator");
      expect(await pageOutcome(() => loadCliSessions())).toEqual({
        kind: "not-found",
      });
      expect(
        await renameCliSession({
          sessionId: syntheticOwnSessionId,
          clientName: "Blocked",
        })
      ).toEqual({
        serverError: m.adminCliRenameFailed({}, { locale: "en-US" }),
      });
    });

    expect(access.reads()).toBeGreaterThan(0);
    expect(localServiceCalls.map(({ method }) => method)).toEqual([
      "inspectApproval",
      "listSessions",
      "approve",
      "revoke",
      "renameSession",
    ]);
    expect(
      localActionLog
        .actions()
        .map(({ operation, changedRecordId, caller, end }) => ({
          operation,
          changedRecordId,
          actorAccountId: caller.actor.accountId,
          outcome: end?.outcome,
        }))
    ).toEqual([
      {
        operation: "AdminCli.approveAuthentication",
        changedRecordId: syntheticApprovalRequestId,
        actorAccountId: access.administrator.accountId,
        outcome: "succeeded",
      },
      {
        operation: "administration.revokeSession",
        changedRecordId: syntheticOwnSessionId,
        actorAccountId: access.administrator.accountId,
        outcome: "succeeded",
      },
      {
        operation: "administration.renameSession",
        changedRecordId: syntheticOwnSessionId,
        actorAccountId: access.administrator.accountId,
        outcome: "succeeded",
      },
    ]);
    expect(revalidatedPaths).toEqual([sessionsPath, sessionsPath]);
  });
});
