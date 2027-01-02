import "@/shared/testing/workspace-test-env";

import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { CallerContextLive } from "@deskohub/workspace-backend";
import {
  StandaloneAccessCodeAdministration as BackendStandaloneAccessCodeAdministration,
  StandaloneAccessCodeCreationError,
} from "@deskohub/workspace-backend/features/access-codes/backend/standalone-access-code-administration.service";
import { standaloneAccessCodeRpcHandlersWith } from "@deskohub/workspace-backend/features/access-codes/standalone-access-code-rpc-handlers";
import {
  RequireAdministratorLive,
  WorkspaceSessionAuthority,
} from "@deskohub/workspace-backend/features/account/auth/rpc-session";
import { AdministrationAccessRpcHandlers } from "@deskohub/workspace-backend/features/administrators/administration-access-rpc-handlers";
import { AccountRoleGrants } from "@deskohub/workspace-backend/features/administrators/backend/account-role-grants.service";
import { ReviewAccounts } from "@deskohub/workspace-backend/features/review-accounts/backend/review-accounts.repository";
import { withAmbientEnv } from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import { inMemoryAdministrationActionLog } from "@deskohub/workspace-backend/shared/testing/administration-action-log-fixtures";
import {
  backendRevisionHeader,
  previewGenerationHeader,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { reportAnswer } from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Cause, Effect, Layer, Predicate } from "effect";
import { renderToStaticMarkup } from "react-dom/server";
import { customerAccountIdSchema } from "@/features/account/customer-account";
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
  installedAccessPreviews,
  type StandaloneCreateCall,
  serveMalformedCurrentAccessApi,
  syntheticAdminUser,
  syntheticAlreadyCreatedOutcome,
  syntheticAttemptId,
  syntheticCleanupTarget,
  syntheticCleanupTargetAttemptId,
  syntheticCreatedOutcome,
  syntheticNoisyCookies,
  syntheticOtherAdminUser,
  syntheticOtherSessionCookie,
  syntheticSessionCookie,
  syntheticValidInput,
} from "./installed-access.test-utils";

const access = mockAdministratorAccess("installed-access");

let currentLocale: Locale = "cs-CZ";
let connectionCalls = 0;
let connectionError: Error | undefined;
let localServiceBuilds = 0;
const localServiceCalls: StandaloneCreateCall[] = [];
const localActionLog = inMemoryAdministrationActionLog();

const requestHeaders = administrationHeaders("/cs-CZ/admin/access-codes");

mock.module("server-only", () => ({}));
const nextServer = await import("next/server");
mock.module("next/server", () => ({
  ...nextServer,
  after: () => undefined,
  connection: async () => {
    connectionCalls += 1;
    if (connectionError) throw connectionError;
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
mock.module("@/features/i18n/server/request-locale", () => ({
  getRequestLocale: () => Promise.resolve(currentLocale),
}));
mock.module("@/features/access-codes/admin/create-access-code-form", () => ({
  CreateStandaloneAccessCodeForm: () => <form aria-label="Access code" />,
}));

const expectNoWebsiteProviders = await monitorWebsiteProviders();

const { AdministrationActionLog } = await import(
  "@/features/admin-cli/administration-action-log.service"
);
const originalActionLogLive = AdministrationActionLog.Live;
AdministrationActionLog.Live = localActionLog.layer;

const { StandaloneAccessCodeAdministration } = await import(
  "@/features/access-codes"
);
const originalStandaloneLive = StandaloneAccessCodeAdministration.Live;
StandaloneAccessCodeAdministration.Live = Layer.effect(
  StandaloneAccessCodeAdministration,
  Effect.sync(() => {
    localServiceBuilds += 1;
    return StandaloneAccessCodeAdministration.of({
      create: (input) => {
        localServiceCalls.push(input);
        return reportAnswer(syntheticCreatedOutcome.outcome, {
          created: "changed",
          "already-created": "unchanged",
        }).pipe(Effect.as(syntheticCreatedOutcome));
      },
    });
  })
);

const { AccessCodesAdministrationScreen, AuthorizedAccessCodeCard } =
  await import("./access-codes-administration-screen");
const { createStandaloneAccessCode } = await import("./actions");

const backendDeps = {
  AdministrationAccessRpcHandlers,
  standaloneAccessCodeRpcHandlersWith,
  StandaloneAccessCodeAdministration: BackendStandaloneAccessCodeAdministration,
  RequireAdministratorLive,
  CallerContextLive,
  WorkspaceSessionAuthority,
  AccountRoleGrants,
  ReviewAccounts,
  inMemoryAdministrationActionLog,
  reportAnswer: (
    outcome: typeof syntheticCreatedOutcome.outcome | "already-created"
  ) =>
    reportAnswer(outcome, {
      created: "changed",
      "already-created": "unchanged",
    }),
};

const {
  disposables,
  openBootSession,
  openInstalledAccessPreview,
  runInInstalledPreview,
  expectLogsExcludeCredentials,
} = installedAccessPreviews(requestHeaders, backendDeps);

afterAll(() => {
  AdministrationActionLog.Live = originalActionLogLive;
  StandaloneAccessCodeAdministration.Live = originalStandaloneLive;
});

const adminAccountId = customerAccountIdSchema.make(syntheticAdminUser.id);
const otherAdminAccountId = customerAccountIdSchema.make(
  syntheticOtherAdminUser.id
);

const drizzleFailure = (label: string) =>
  new EffectDrizzleQueryError({
    query: "select 1",
    params: [],
    cause: Cause.fail(new Error(label)),
  });

const expectFailedClosed = async <A,>(load: () => Promise<A>) => {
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
  expect(localServiceBuilds).toBe(0);
  expect(localServiceCalls).toEqual([]);
  expect(localActionLog.actions()).toEqual([]);
};

beforeEach(() => {
  access.reset();
  currentLocale = "cs-CZ";
  connectionCalls = 0;
  connectionError = undefined;
  localServiceBuilds = 0;
  localServiceCalls.length = 0;
  localActionLog.reset();
});

describe("installed preview standalone access-code form authorization", () => {
  test("keeps the frame in the static shell before authorizing the administrator", async () => {
    access.set("signed-out");
    const preview = await openInstalledAccessPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(true),
    });

    const headers = new Headers({
      cookie: syntheticSessionCookie,
      "x-deskohub-administration-path": "/cs-CZ/admin/access-codes",
    });

    const shellMarkup = await runInInstalledPreview(
      preview,
      headers,
      async () => {
        const shell = await AccessCodesAdministrationScreen();
        expect(connectionCalls).toBe(0);
        expect(preview.world.envelopes).toEqual([]);
        expect(preview.api.accessRpcRequests).toEqual([]);
        const html = renderToStaticMarkup(shell);
        // Allow any React Suspense pre-render attempt to settle before teardown.
        await new Promise((resolve) => setTimeout(resolve, 0));
        return html;
      }
    );

    expect(shellMarkup).toContain(
      m.accessCodesPageTitle({}, { locale: "cs-CZ" })
    );
    expect(shellMarkup).toContain(
      m.accessCodesFormLoading({}, { locale: "cs-CZ" })
    );
    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });

  test("authorizes the card over the paired API with allowlisted cookie, zero PII on the wire, and zero local execution", async () => {
    access.set("signed-out");
    const preview = await openInstalledAccessPreview(own, {
      getSession: async (headers) =>
        headers.get("cookie") === syntheticSessionCookie
          ? { user: syntheticAdminUser }
          : null,
      hasGrant: (lookup) =>
        Effect.succeed(
          lookup.role === "administrator" &&
            lookup.accountId === syntheticAdminUser.id
        ),
    });

    const headers = new Headers({
      cookie: syntheticNoisyCookies,
      "x-deskohub-administration-path": "/cs-CZ/admin/access-codes",
    });

    const cardMarkup = await withAmbientEnv(
      { WORKSPACE_ADMIN_TRANSPORT: "local" },
      () =>
        runInInstalledPreview(preview, headers, async () =>
          renderToStaticMarkup(await AuthorizedAccessCodeCard())
        )
    );

    expect(cardMarkup).toContain('<form aria-label="Access code">');
    expect(connectionCalls).toBe(1);
    expect(preview.api.accessRpcRequests).toHaveLength(1);
    expect(preview.api.forwardedCookies).toEqual([syntheticSessionCookie]);
    expect(preview.api.sessionQueries).toEqual([
      { disableRefresh: true, disableCookieCache: true },
    ]);
    expect(preview.api.grantLookups).toEqual([
      { accountId: adminAccountId, role: "administrator" },
    ]);
    expect(preview.api.actionLog.actions()).toEqual([]);
    expect(preview.api.serviceCreateCalls).toEqual([]);
    expect(
      preview.world.envelopes.every(
        (envelope) =>
          envelope.bound && envelope.authorized && envelope.privateRequest
      )
    ).toBe(true);
    expect(preview.api.rawResponses).toHaveLength(1);
    const [wireBody] = preview.api.rawResponses;
    expect(wireBody).not.toContain(syntheticAdminUser.email);
    expect(wireBody).not.toContain(syntheticAdminUser.id);
    expect(wireBody).not.toContain(syntheticAdminUser.name);
    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });

  test("redirects signed-out, stale, and unverified callers to sign-in without local fallback or grant lookups", async () => {
    access.set("administrator");
    const stalePreview = await openInstalledAccessPreview(own, {
      getSession: async () => null,
      hasGrant: () => Effect.succeed(true),
    });
    const unverifiedPreview = await openInstalledAccessPreview(own, {
      getSession: async (headers) =>
        headers.get("cookie") === syntheticSessionCookie
          ? { user: { ...syntheticAdminUser, emailVerified: false } }
          : null,
      hasGrant: () => Effect.succeed(true),
    });

    const cases: ReadonlyArray<
      readonly [typeof stalePreview, Locale, string, string | undefined]
    > = [
      [stalePreview, "cs-CZ", "/cs-CZ/admin/access-codes", undefined],
      [
        stalePreview,
        "en-US",
        "/en-US/admin/access-codes",
        syntheticSessionCookie,
      ],
      [
        unverifiedPreview,
        "cs-CZ",
        "/cs-CZ/admin/access-codes",
        syntheticSessionCookie,
      ],
    ];

    for (const [preview, locale, path, cookie] of cases) {
      currentLocale = locale;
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
          () => pageOutcome(AuthorizedAccessCodeCard),
          path
        )
      ).toEqual({
        kind: "redirect",
        location: `/${locale}/auth/sign-in?returnTo=${encodeURIComponent(path)}`,
      });
    }

    expect(stalePreview.api.grantLookups).toEqual([]);
    expect(unverifiedPreview.api.grantLookups).toEqual([]);
    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });

  test("answers 404 for non-administrators, pending-deletion accounts, and review accounts without rendering the form", async () => {
    access.set("administrator");
    const headers = new Headers({
      cookie: syntheticSessionCookie,
      "x-deskohub-administration-path": "/cs-CZ/admin/access-codes",
    });

    const nonAdmin = await openInstalledAccessPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(false),
    });
    const pendingDeletion = await openInstalledAccessPreview(own, {
      getSession: async () => ({
        user: { ...syntheticAdminUser, deletionRequestedAt: new Date(0) },
      }),
      hasGrant: () => Effect.succeed(true),
    });
    const reviewAccount = await openInstalledAccessPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(true),
      review: true,
    });

    for (const preview of [nonAdmin, pendingDeletion, reviewAccount]) {
      expect(
        await runInInstalledPreview(preview, headers, () =>
          pageOutcome(AuthorizedAccessCodeCard)
        )
      ).toEqual({ kind: "not-found" });
      expect(preview.api.serviceCreateCalls).toEqual([]);
    }

    expect(nonAdmin.api.grantLookups).toEqual([
      { accountId: adminAccountId, role: "administrator" },
    ]);
    expect(pendingDeletion.api.grantLookups).toEqual([]);
    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });

  test("isolates sibling previews and enforces grant revocation on the very next page render", async () => {
    let ownGranted = true;
    const ownPreview = await openInstalledAccessPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(ownGranted),
    });
    const siblingPreview = await openInstalledAccessPreview(sibling, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(false),
    });

    const headers = new Headers({
      cookie: syntheticSessionCookie,
      "x-deskohub-administration-path": "/cs-CZ/admin/access-codes",
    });

    const [ownOutcome, siblingOutcome] = await Promise.all([
      runInInstalledPreview(ownPreview, headers, () =>
        pageOutcome(AuthorizedAccessCodeCard)
      ),
      runInInstalledPreview(siblingPreview, headers, () =>
        pageOutcome(AuthorizedAccessCodeCard)
      ),
    ]);

    expect(ownOutcome.kind).toBe("ok");
    if (ownOutcome.kind === "ok") {
      expect(renderToStaticMarkup(ownOutcome.value)).toContain(
        '<form aria-label="Access code">'
      );
    }
    expect(siblingOutcome).toEqual({ kind: "not-found" });

    ownGranted = false;
    expect(
      await runInInstalledPreview(ownPreview, headers, () =>
        pageOutcome(AuthorizedAccessCodeCard)
      )
    ).toEqual({ kind: "not-found" });
    expectNoLocalExecution();
  });

  test("fails closed on session, grant, review, HTTP, malformed, tampered, unsupported, disabled, closed, and escaped failures", async () => {
    access.set("administrator");
    const headers = new Headers({
      cookie: syntheticSessionCookie,
      "x-deskohub-administration-path": "/cs-CZ/admin/access-codes",
    });

    const sessionThrows = await openInstalledAccessPreview(own, {
      getSession: async () => {
        throw new Error("Synthetic session authority failure");
      },
    });
    const grantFails = await openInstalledAccessPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.fail(drizzleFailure("Synthetic grant failure")),
    });
    const reviewFails = await openInstalledAccessPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      reviewFails: () => drizzleFailure("Synthetic review failure"),
    });
    const httpError = await openInstalledAccessPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
    });
    const httpBase = httpError.world.provider.answer;
    httpError.world.provider.answer = (request) =>
      request.method === "POST"
        ? Promise.resolve(new Response("synthetic-error", { status: 500 }))
        : httpBase(request);

    const tampered = await openInstalledAccessPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
    });
    const tamperedBase = tampered.world.provider.answer;
    tampered.world.provider.answer = async (request) => {
      const response = await tamperedBase(request);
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

    const disabledIdentity = await openInstalledAccessPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
    });
    disabledIdentity.world.provider.enabled = false;

    for (const preview of [
      sessionThrows,
      grantFails,
      reviewFails,
      httpError,
      tampered,
      disabledIdentity,
    ]) {
      await expectFailedClosed(() =>
        runInInstalledPreview(preview, headers, AuthorizedAccessCodeCard)
      );
    }
    expect(disabledIdentity.world.envelopes).toEqual([]);

    // Malformed AdminAccess.currentAccess wire payload fails closed.
    const malformedWorld = bootWorld(
      own,
      recordsFor(bindingFor(own), bindingFor(sibling))
    );
    malformedWorld.provider.answer = serveMalformedCurrentAccessApi(
      own,
      "admin",
      backendDeps,
      disposables
    );
    const { session: malformedSession } = await openBootSession(
      malformedWorld,
      malformedWorld.dependencies,
      conflictingAmbientConfig
    );
    await expectFailedClosed(() =>
      runInInstalledPreview(
        { session: malformedSession, origin: originOf(own) },
        headers,
        AuthorizedAccessCodeCard
      )
    );

    // Paired API lacking AdminAccess.currentAccess fails closed even without a cookie.
    const bareWorld = bootWorld(own, recordsFor(bindingFor(own)));
    const { session: bareSession } = await openBootSession(
      bareWorld,
      bareWorld.dependencies,
      conflictingAmbientConfig
    );
    await expectFailedClosed(() =>
      runInInstalledPreview(
        { session: bareSession, origin: originOf(own) },
        new Headers({
          "x-deskohub-administration-path": "/cs-CZ/admin/access-codes",
        }),
        AuthorizedAccessCodeCard
      )
    );

    // Closed preview and escaped callback refuse without issuing RPCs or local fallback.
    const closing = await openInstalledAccessPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
    });
    let lateRun: (() => Promise<void>) | undefined;
    await runInInstalledPreview(closing, headers, async () => {
      await closing.close();
      await expectFailedClosed(AuthorizedAccessCodeCard);
      const gate = Promise.withResolvers<void>();
      const pending = gate.promise.then(() =>
        expectFailedClosed(AuthorizedAccessCodeCard)
      );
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

  test("propagates connection() control flow errors without contacting the paired API or local auth", async () => {
    access.set("administrator");
    const preview = await openInstalledAccessPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(true),
    });
    const bailout = new Error("Synthetic prerender bailout");
    connectionError = bailout;

    await expect(
      runInInstalledPreview(
        preview,
        new Headers({
          cookie: syntheticSessionCookie,
          "x-deskohub-administration-path": "/cs-CZ/admin/access-codes",
        }),
        AuthorizedAccessCodeCard
      )
    ).rejects.toBe(bailout);
    expect(preview.world.envelopes).toEqual([]);
    expectNoLocalExecution();
  });
});

describe("installed preview standalone access-code creation action", () => {
  test("creates through the real backend handler with backend-derived provenance, cleanup confirmation, remote audit, and zero local execution", async () => {
    access.set("signed-out");
    let nextOutcome:
      | typeof syntheticCreatedOutcome
      | typeof syntheticAlreadyCreatedOutcome = syntheticCreatedOutcome;
    const preview = await openInstalledAccessPreview(own, {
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
      create: () =>
        backendDeps
          .reportAnswer(nextOutcome.outcome)
          .pipe(Effect.as(nextOutcome)),
    });

    const csHeaders = new Headers({
      cookie: syntheticNoisyCookies,
      referer: `${preview.origin}/cs-CZ/admin/access-codes`,
    });
    const enHeaders = new Headers({
      cookie: syntheticOtherSessionCookie,
      referer: `${preview.origin}/en-US/admin/access-codes`,
    });

    const { created, replayed } = await withAmbientEnv(
      { WORKSPACE_ADMIN_TRANSPORT: "local" },
      async () => {
        const first = await runInInstalledPreview(preview, csHeaders, () =>
          createStandaloneAccessCode(syntheticValidInput)
        );
        nextOutcome = syntheticAlreadyCreatedOutcome;
        const second = await runInInstalledPreview(
          preview,
          enHeaders,
          () =>
            createStandaloneAccessCode({
              ...syntheticValidInput,
              providerCredentialRemovedAttemptId:
                syntheticCleanupTargetAttemptId,
            }),
          "/en-US/admin/access-codes"
        );
        return { created: first, replayed: second };
      }
    );

    expect(created).toEqual({
      data: { status: "succeeded", outcome: syntheticCreatedOutcome },
    });
    expect(replayed).toEqual({
      data: { status: "succeeded", outcome: syntheticAlreadyCreatedOutcome },
    });
    expect(preview.api.forwardedCookies).toEqual([
      syntheticSessionCookie,
      syntheticOtherSessionCookie,
    ]);
    expect(preview.api.serviceCreateCalls).toEqual([
      {
        attemptId: syntheticAttemptId,
        actor: {
          accountId: adminAccountId,
          email: syntheticAdminUser.email,
        },
        source: "admin-ui",
        request: {
          name: syntheticValidInput.name,
          startsAt: syntheticValidInput.startsAt,
          endsAt: syntheticValidInput.endsAt,
        },
      },
      {
        attemptId: syntheticAttemptId,
        actor: {
          accountId: otherAdminAccountId,
          email: syntheticOtherAdminUser.email,
        },
        source: "admin-ui",
        request: {
          name: syntheticValidInput.name,
          startsAt: syntheticValidInput.startsAt,
          endsAt: syntheticValidInput.endsAt,
        },
        providerCredentialRemovedAttemptId: syntheticCleanupTargetAttemptId,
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
          end,
        }))
    ).toEqual([
      {
        operation: "administration.createStandaloneAccessCode",
        changedRecordId: syntheticAttemptId,
        actorAccountId: adminAccountId,
        channel: "AdminUi",
        end: { outcome: "succeeded" },
      },
      {
        operation: "administration.createStandaloneAccessCode",
        changedRecordId: syntheticAttemptId,
        actorAccountId: otherAdminAccountId,
        channel: "AdminUi",
        end: { outcome: "replayed" },
      },
    ]);
    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });

  test("preserves editable creation failures, cleanup targets, and targetless unavailable defects through the real backend handler", async () => {
    let errorToFail: StandaloneAccessCodeCreationError =
      new StandaloneAccessCodeCreationError({
        attemptId: syntheticAttemptId,
        outcome: "rejected",
        message: "Synthetic rejection",
      });

    const preview = await openInstalledAccessPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(true),
      create: () => Effect.fail(errorToFail),
    });

    const csHeaders = new Headers({
      cookie: syntheticSessionCookie,
      referer: `${preview.origin}/cs-CZ/admin/access-codes`,
    });
    const enHeaders = new Headers({
      cookie: syntheticSessionCookie,
      referer: `${preview.origin}/en-US/admin/access-codes`,
    });

    await runInInstalledPreview(preview, csHeaders, async () => {
      for (const outcome of [
        "rejected",
        "in-progress",
        "unavailable",
        "reconciled",
      ] as const) {
        errorToFail = new StandaloneAccessCodeCreationError({
          attemptId: syntheticAttemptId,
          outcome,
          message: `Synthetic ${outcome}`,
        });
        expect(await createStandaloneAccessCode(syntheticValidInput)).toEqual({
          data: { status: "failed", outcome: { outcome } },
        });
      }

      for (const outcome of ["ambiguous", "cleanup-required"] as const) {
        errorToFail = new StandaloneAccessCodeCreationError({
          attemptId: syntheticAttemptId,
          outcome,
          cleanupTarget: syntheticCleanupTarget,
          message: `Synthetic ${outcome}`,
        });
        expect(await createStandaloneAccessCode(syntheticValidInput)).toEqual({
          data: {
            status: "failed",
            outcome: { outcome, cleanupTarget: syntheticCleanupTarget },
          },
        });
      }

      // Target-bearing failure missing its cleanup target answers as unavailable defect.
      errorToFail = new StandaloneAccessCodeCreationError({
        attemptId: syntheticAttemptId,
        outcome: "ambiguous",
        message: "Synthetic missing target",
      });
      expect(await createStandaloneAccessCode(syntheticValidInput)).toEqual({
        serverError: m.accessCodesActionFailedUnexpectedly(
          {},
          { locale: "cs-CZ" }
        ),
      });
    });

    await runInInstalledPreview(
      preview,
      enHeaders,
      async () => {
        errorToFail = new StandaloneAccessCodeCreationError({
          attemptId: syntheticAttemptId,
          outcome: "cleanup-required",
          message: "Synthetic missing cleanup target",
        });
        expect(await createStandaloneAccessCode(syntheticValidInput)).toEqual({
          serverError: m.accessCodesActionFailedUnexpectedly(
            {},
            { locale: "en-US" }
          ),
        });
      },
      "/en-US/admin/access-codes"
    );

    expect(preview.api.actionLog.actions().map(({ end }) => end)).toEqual([
      { outcome: "failed", failure: "rejected" },
      { outcome: "failed", failure: "in-progress" },
      { outcome: "failed", failure: "unavailable" },
      { outcome: "failed", failure: "reconciled" },
      { outcome: "failed", failure: "ambiguous" },
      { outcome: "failed", failure: "cleanup-required" },
      { outcome: "failed", failure: "StandaloneAccessCodeUnavailable" },
      { outcome: "failed", failure: "StandaloneAccessCodeUnavailable" },
    ]);
    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });

  test("validates input strictly before contacting the paired API", async () => {
    const preview = await openInstalledAccessPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(true),
    });

    const headers = new Headers({
      cookie: syntheticSessionCookie,
      referer: `${preview.origin}/en-US/admin/access-codes`,
    });

    await runInInstalledPreview(preview, headers, async () => {
      const invalidWindow = await createStandaloneAccessCode({
        ...syntheticValidInput,
        endsAt: "2026-09-10T09:00",
      });
      expect(invalidWindow).toMatchObject({
        validationErrors: {
          formErrors: [],
          fieldErrors: {
            endsAt: ["The end must be 1 to 672 hours after the start."],
          },
        },
      });

      // Excess provenance fields must be rejected before any RPC is sent.
      const excessInput = { ...syntheticValidInput, source: "dhw-cli" };
      const excessResult = await createStandaloneAccessCode(excessInput);
      expect(excessResult.validationErrors).toBeDefined();
    });

    expect(preview.api.accessRpcRequests).toEqual([]);
    expect(preview.api.serviceCreateCalls).toEqual([]);
    expect(preview.api.actionLog.actions()).toEqual([]);
    expectNoLocalExecution();
  });

  test("refuses signed-out, unverified, non-admin, pending-deletion, and review callers with localized sign-in copy and zero backend calls", async () => {
    access.set("administrator");
    const scenarios = [
      {
        name: "signed-out",
        preview: await openInstalledAccessPreview(own, {
          getSession: async () => null,
        }),
        cookie: undefined,
        expectedGrantLookups: 0,
      },
      {
        name: "stale-cookie",
        preview: await openInstalledAccessPreview(own, {
          getSession: async () => null,
        }),
        cookie: syntheticSessionCookie,
        expectedGrantLookups: 0,
      },
      {
        name: "unverified",
        preview: await openInstalledAccessPreview(own, {
          getSession: async () => ({
            user: { ...syntheticAdminUser, emailVerified: false },
          }),
        }),
        cookie: syntheticSessionCookie,
        expectedGrantLookups: 0,
      },
      {
        name: "non-admin",
        preview: await openInstalledAccessPreview(own, {
          getSession: async () => ({ user: syntheticAdminUser }),
          hasGrant: () => Effect.succeed(false),
        }),
        cookie: syntheticSessionCookie,
        expectedGrantLookups: 1,
      },
      {
        name: "pending-deletion",
        preview: await openInstalledAccessPreview(own, {
          getSession: async () => ({
            user: { ...syntheticAdminUser, deletionRequestedAt: new Date(0) },
          }),
          hasGrant: () => Effect.succeed(true),
        }),
        cookie: syntheticSessionCookie,
        expectedGrantLookups: 0,
      },
      {
        name: "review",
        preview: await openInstalledAccessPreview(own, {
          getSession: async () => ({ user: syntheticAdminUser }),
          hasGrant: () => Effect.succeed(true),
          review: true,
        }),
        cookie: syntheticSessionCookie,
        expectedGrantLookups: 0,
      },
    ];

    for (const scenario of scenarios) {
      const headers = new Headers({
        referer: `${scenario.preview.origin}/cs-CZ/admin/access-codes`,
      });
      if (scenario.cookie) {
        headers.set("cookie", scenario.cookie);
      }
      const result = await runInInstalledPreview(
        scenario.preview,
        headers,
        () => createStandaloneAccessCode(syntheticValidInput)
      );
      expect(result).toEqual({
        serverError: m.accessCodesAuthenticationRequired(
          {},
          { locale: "cs-CZ" }
        ),
      });
      expect(scenario.preview.api.serviceCreateCalls).toEqual([]);
      expect(scenario.preview.api.actionLog.actions()).toEqual([]);
      expect(scenario.preview.api.grantLookups).toHaveLength(
        scenario.expectedGrantLookups
      );
    }

    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });

  test("isolates sibling previews, re-checks authority after page load, never retries mutations, and fails closed on drift or closed scopes", async () => {
    let ownGranted = true;
    const ownPreview = await openInstalledAccessPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(ownGranted),
    });
    const siblingPreview = await openInstalledAccessPreview(sibling, {
      getSession: async () => ({ user: syntheticAdminUser }),
      hasGrant: () => Effect.succeed(false),
    });

    const ownHeaders = new Headers({
      cookie: syntheticSessionCookie,
      referer: `${ownPreview.origin}/en-US/admin/access-codes`,
      "x-deskohub-administration-path": "/en-US/admin/access-codes",
    });
    const siblingHeaders = new Headers({
      cookie: syntheticSessionCookie,
      referer: `${siblingPreview.origin}/en-US/admin/access-codes`,
    });

    const [ownResult, siblingResult] = await Promise.all([
      runInInstalledPreview(ownPreview, ownHeaders, () =>
        createStandaloneAccessCode(syntheticValidInput)
      ),
      runInInstalledPreview(siblingPreview, siblingHeaders, () =>
        createStandaloneAccessCode(syntheticValidInput)
      ),
    ]);
    expect(ownResult).toEqual({
      data: { status: "succeeded", outcome: syntheticCreatedOutcome },
    });
    expect(siblingResult).toEqual({
      serverError: m.accessCodesAuthenticationRequired({}, { locale: "en-US" }),
    });
    expect(siblingPreview.api.serviceCreateCalls).toEqual([]);

    // Page authorization never grants mutation authority once revoked.
    currentLocale = "en-US";
    expect(
      await runInInstalledPreview(
        ownPreview,
        ownHeaders,
        () => pageOutcome(AuthorizedAccessCodeCard),
        "/en-US/admin/access-codes"
      )
    ).toMatchObject({ kind: "ok" });
    ownGranted = false;
    expect(
      await runInInstalledPreview(
        ownPreview,
        ownHeaders,
        () => createStandaloneAccessCode(syntheticValidInput),
        "/en-US/admin/access-codes"
      )
    ).toEqual({
      serverError: m.accessCodesAuthenticationRequired({}, { locale: "en-US" }),
    });
    expect(ownPreview.api.serviceCreateCalls).toHaveLength(1);

    // Failing mutation (HTTP 500, HTTP 401, tampered revision) sends at most once: zero retries!
    for (const mode of ["http-500", "http-401", "tampered"] as const) {
      const failing = await openInstalledAccessPreview(own, {
        getSession: async () => ({ user: syntheticAdminUser }),
      });
      const rpcPosts: string[] = [];
      const base = failing.world.provider.answer;
      failing.world.provider.answer = async (request) => {
        if (request.method !== "POST") return base(request);
        const body = await request.clone().text();
        if (body.includes("AdminAccess.createStandaloneAccessCode")) {
          rpcPosts.push(body);
        }
        if (mode === "http-500") return new Response("err", { status: 500 });
        if (mode === "http-401") return new Response("unauth", { status: 401 });
        const response = await base(request);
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
      const headers = new Headers({
        cookie: syntheticSessionCookie,
        referer: `${failing.origin}/en-US/admin/access-codes`,
      });
      expect(
        await runInInstalledPreview(failing, headers, () =>
          createStandaloneAccessCode(syntheticValidInput)
        )
      ).toEqual({
        serverError: m.accessCodesCreateFailed({}, { locale: "en-US" }),
      });
      expect(rpcPosts).toHaveLength(1);
    }

    // Backend audit log failure refuses before calling standalone service.
    const auditRefused = await openInstalledAccessPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
      refuseActionLog: true,
    });
    expect(
      await runInInstalledPreview(
        auditRefused,
        new Headers({
          cookie: syntheticSessionCookie,
          referer: `${auditRefused.origin}/en-US/admin/access-codes`,
        }),
        () => createStandaloneAccessCode(syntheticValidInput)
      )
    ).toEqual({
      serverError: m.accessCodesCreateFailed({}, { locale: "en-US" }),
    });
    expect(auditRefused.api.serviceCreateCalls).toEqual([]);

    // Paired API lacking AdminAccess.createStandaloneAccessCode fails closed.
    const bareWorld = bootWorld(own, recordsFor(bindingFor(own)));
    const { session: bareSession } = await openBootSession(
      bareWorld,
      bareWorld.dependencies,
      conflictingAmbientConfig
    );
    expect(
      await runInInstalledPreview(
        { session: bareSession, origin: originOf(own) },
        new Headers({
          cookie: syntheticSessionCookie,
          referer: `${originOf(own)}/en-US/admin/access-codes`,
        }),
        () => createStandaloneAccessCode(syntheticValidInput)
      )
    ).toEqual({
      serverError: m.accessCodesCreateFailed({}, { locale: "en-US" }),
    });

    // Closed preview and escaped callback refuse with zero RPCs.
    const closing = await openInstalledAccessPreview(own, {
      getSession: async () => ({ user: syntheticAdminUser }),
    });
    let lateAction: (() => Promise<void>) | undefined;
    await runInInstalledPreview(
      closing,
      new Headers({
        cookie: syntheticSessionCookie,
        referer: `${closing.origin}/en-US/admin/access-codes`,
      }),
      async () => {
        await closing.close();
        expect(await createStandaloneAccessCode(syntheticValidInput)).toEqual({
          serverError: m.accessCodesCreateFailed({}, { locale: "en-US" }),
        });
        const gate = Promise.withResolvers<void>();
        const pending = gate.promise.then(async () => {
          expect(await createStandaloneAccessCode(syntheticValidInput)).toEqual(
            {
              serverError: m.accessCodesCreateFailed({}, { locale: "en-US" }),
            }
          );
        });
        lateAction = () => {
          gate.resolve();
          return pending;
        };
      }
    );
    await lateAction?.();
    expect(closing.world.envelopes).toEqual([]);
    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });
});

describe("ordinary non-installed standalone access-code behavior", () => {
  test("preserves local authorization, local service execution, and local audit outside installed previews", async () => {
    currentLocale = "en-US";
    const cardMarkup = await requestHeaders.run(
      new Headers({
        "x-deskohub-administration-path": "/en-US/admin/access-codes",
      }),
      async () => renderToStaticMarkup(await AuthorizedAccessCodeCard())
    );
    expect(cardMarkup).toContain('<form aria-label="Access code">');
    expect(access.reads()).toBe(1);

    const created = await withAmbientEnv(
      { WORKSPACE_ADMIN_TRANSPORT: "local" },
      () =>
        requestHeaders.run(
          new Headers({
            referer: "https://deskohub.test/en-US/admin/access-codes",
          }),
          () => createStandaloneAccessCode(syntheticValidInput)
        )
    );
    expect(created).toEqual({
      data: { status: "succeeded", outcome: syntheticCreatedOutcome },
    });
    expect(access.reads()).toBe(2);
    expect(localServiceBuilds).toBe(1);
    expect(localServiceCalls).toEqual([
      {
        attemptId: syntheticAttemptId,
        actor: access.administrator,
        source: "admin-ui",
        request: {
          name: syntheticValidInput.name,
          startsAt: syntheticValidInput.startsAt,
          endsAt: syntheticValidInput.endsAt,
        },
      },
    ]);
    expect(localActionLog.actions()).toHaveLength(1);
    expect(localActionLog.actions()[0]).toMatchObject({
      operation: "administration.createStandaloneAccessCode",
      changedRecordId: syntheticAttemptId,
      end: { outcome: "succeeded" },
    });
  });
});
