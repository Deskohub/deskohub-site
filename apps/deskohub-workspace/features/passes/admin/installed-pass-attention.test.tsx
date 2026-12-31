import "@/shared/testing/workspace-test-env";

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { CurrentAdministrationCaller } from "@deskohub/workspace-admin-api";
import {
  AdministrationAccountId,
  AdministrationDotyposCustomerId,
  AdministrationWorkspaceReservationId,
} from "@deskohub/workspace-admin-api/identifiers";
import { withAmbientEnv } from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import { recordAdministratorAccess } from "@deskohub/workspace-backend/shared/testing/administration-rpc.test-utils";
import {
  backendRevisionHeader,
  previewGenerationHeader,
} from "@deskohub/workspace-cloud-run/preview-generation";
import {
  AdminPassesRpcs,
  AdminPassesUnavailable,
  layerCallerContextClient,
  layerWorkspaceRpcProtocol,
  makeWorkspaceRpcClient,
  RequireAdministrator,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import {
  Cause,
  ConfigProvider,
  Effect,
  Exit,
  Layer,
  Logger,
  Predicate,
  Redacted,
  Schema,
} from "effect";
import { FetchHttpClient, HttpRouter } from "effect/http";
import { RpcGroup, RpcServer } from "effect/rpc";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { m } from "@/features/administration/i18n";
import { administrationHeaders } from "@/features/administration/installed-administration.test-utils";
import { mockAdministratorAccess } from "@/features/administrators/server/administrator-access.test-utils";
import type { Locale } from "@/features/i18n";
import { orderIdSchema } from "@/features/order";
import { withWorkspaceRequestContext } from "@/shared/backend/workspace-request-context";
import { RouteLocaleProvider } from "@/shared/i18n/route-locale";
import { originOf } from "@/shared/rpc/preview-cache-receiver.test-utils";
import {
  bootWorld,
  recordsFor,
} from "@/shared/rpc/preview-frontend-bootstrap.test-utils";
import { withPreviewFrontendSession } from "@/shared/rpc/preview-frontend-request.server";
import { conflictingAmbientConfig } from "@/shared/rpc/preview-frontend-request.test-utils";
import { own, sibling } from "@/shared/rpc/preview-frontend-session.test-utils";
import { bindingFor } from "@/shared/rpc/preview-frontend-startup.test-utils";
import { WorkspaceRpcConnection } from "@/shared/rpc/workspace-rpc-client.server";
import { pageOutcome } from "@/shared/testing/page-outcome.test-utils";
import { captureWorkspaceLogs } from "@/shared/testing/workspace-telemetry.test-utils";
import {
  heldChangesFixture,
  heldWithdrawalsFixture,
  installedPassPreviews,
  localHeldChangesFixture,
  localHeldWithdrawalsFixture,
  localUnreleasedPassesFixture,
  passDetailFixture,
  syntheticNoisyCookies,
  syntheticPreviewAdminUser,
  syntheticSessionCookie,
  unreleasedPassesFixture,
} from "./installed-pass-attention.test-utils";

const access = mockAdministratorAccess("installed-pass-attention");

let currentLocale: Locale = "cs-CZ";
let globalReleaseState: "on" | "off" = "on";
let globalReleaseReads = 0;
let connectionCalls = 0;
let localDbBuilds = 0;
let localDotyposBuilds = 0;
let localHeldChangesCalls = 0;
let localHeldWithdrawalsCalls = 0;
let localUnreleasedCalls = 0;

const requestHeaders = administrationHeaders("/cs-CZ/admin");

const router = {
  bfcacheId: "synthetic-passes",
  back: () => undefined,
  forward: () => undefined,
  refresh: () => undefined,
  push: () => undefined,
  replace: () => undefined,
  prefetch: () => undefined,
};

mock.module("server-only", () => ({}));
const nextServer = await import("next/server");
mock.module("next/server", () => ({
  ...nextServer,
  after: () => {},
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
mock.module("@/features/feature-flags/backend/global-release.server", () => ({
  loadGlobalRelease: async () => {
    globalReleaseReads += 1;
    return globalReleaseState;
  },
}));

const { WorkspaceDatabase } = await import("@/db/database.service");
const { makeRecordingWorkspaceDatabase } = await import(
  "@/shared/testing/workspace-recording-database.test-utils"
);
const recordedDatabase = await makeRecordingWorkspaceDatabase();
const originalDatabaseLayer = WorkspaceDatabase.Default;
afterAll(() => {
  WorkspaceDatabase.Default = originalDatabaseLayer;
});
WorkspaceDatabase.Default = Layer.unwrap(
  Effect.sync(() => {
    localDbBuilds += 1;
    return recordedDatabase.layer;
  })
);
const dotyposConfig = await import("@/shared/backend/config/dotypos.config");
mock.module("@/shared/backend/config/dotypos.config", () => ({
  ...dotyposConfig,
  WorkspaceDotyposLayer: Layer.effectDiscard(
    Effect.sync(() => {
      localDotyposBuilds += 1;
    })
  ),
}));

const heldChangesModule = await import(
  "@deskohub/workspace-backend/features/passes/admin/held-pass-changes"
);
mock.module(
  "@deskohub/workspace-backend/features/passes/admin/held-pass-changes",
  () => ({
    ...heldChangesModule,
    listHeldPassChanges: () =>
      Effect.sync(() => {
        localHeldChangesCalls += 1;
        return localHeldChangesFixture;
      }),
  })
);
const unreleasedPassesModule = await import(
  "@deskohub/workspace-backend/features/passes/admin/unreleased-passes"
);
mock.module(
  "@deskohub/workspace-backend/features/passes/admin/unreleased-passes",
  () => ({
    ...unreleasedPassesModule,
    listUnreleasedPasses: () =>
      Effect.sync(() => {
        localUnreleasedCalls += 1;
        return localUnreleasedPassesFixture;
      }),
  })
);
const passWithdrawalsModule = await import(
  "@deskohub/workspace-backend/features/passes/admin/pass-withdrawals"
);
mock.module(
  "@deskohub/workspace-backend/features/passes/admin/pass-withdrawals",
  () => ({
    ...passWithdrawalsModule,
    listHeldPassWithdrawalSummaries: () =>
      Effect.sync(() => {
        localHeldWithdrawalsCalls += 1;
        return localHeldWithdrawalsFixture;
      }),
  })
);

const {
  loadAdminCustomerPasses,
  loadAdminPass,
  loadAdminPasses,
  loadHeldPassChanges,
  loadHeldPassWithdrawals,
  loadReservationPassLinks,
  loadUnreleasedPasses,
} = await import("./pass-page-data.server");
const {
  listAdministrationHeldPassChanges,
  listAdministrationUnreleasedPasses,
} = await import("./pass-change-transport.server");
const { listAdministrationHeldPassWithdrawals } = await import(
  "./pass-withdrawals-transport.server"
);
const { AdminPassDetailScreen } = await import("./pass-detail-screen");
const { PassChangeAttention, UnreleasedPassAttention } = await import(
  "./pass-change-attention"
);
const { PassWithdrawalAttention } = await import("./pass-withdrawal-attention");

const { openBootSession, disposables, openInstalledPassPreview } =
  installedPassPreviews(recordAdministratorAccess);
const workspaceLogs = captureWorkspaceLogs();

type InstalledPassPreview = Awaited<
  ReturnType<typeof openInstalledPassPreview>
>;

const runInInstalledPreview = <A,>(
  preview: Pick<InstalledPassPreview, "session" | "origin">,
  headers: Headers,
  run: () => Promise<A>,
  path = "/cs-CZ/admin"
) =>
  withPreviewFrontendSession(
    preview.session,
    new Request(`${preview.origin}${path}`),
    () => requestHeaders.run(headers, run)
  );

const attentionLoaders: ReadonlyArray<
  readonly [string, () => Promise<unknown>]
> = [
  ["loadHeldPassChanges", loadHeldPassChanges],
  ["loadHeldPassWithdrawals", loadHeldPassWithdrawals],
  ["loadUnreleasedPasses", loadUnreleasedPasses],
] as const;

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
  expect(globalReleaseReads).toBe(0);
  expect(localDbBuilds).toBe(0);
  expect(localDotyposBuilds).toBe(0);
  expect(localHeldChangesCalls).toBe(0);
  expect(localHeldWithdrawalsCalls).toBe(0);
  expect(localUnreleasedCalls).toBe(0);
};

const expectLogsExcludeCredentials = () => {
  const serialized = JSON.stringify(workspaceLogs.records());
  expect(serialized).not.toContain(syntheticSessionCookie);
  expect(serialized).not.toContain("synthetic-pass-attention-session");
  expect(serialized).not.toContain(syntheticPreviewAdminUser.email);
  expect(serialized).not.toContain(syntheticPreviewAdminUser.id);
};

beforeEach(() => {
  access.reset();
  currentLocale = "cs-CZ";
  globalReleaseState = "on";
  globalReleaseReads = 0;
  connectionCalls = 0;
  localDbBuilds = 0;
  localDotyposBuilds = 0;
  localHeldChangesCalls = 0;
  localHeldWithdrawalsCalls = 0;
  localUnreleasedCalls = 0;
});

afterEach(() => {
  workspaceLogs.reset();
});

describe("installed preview read-only pass attention loaders", () => {
  test("reads all three attention widgets from the paired API without local auth, ambient database, providers, pass flags, or post-processing", async () => {
    access.set("signed-out");
    globalReleaseState = "off";
    const preview = await openInstalledPassPreview(own, {
      getSession: async (headers) =>
        headers.get("cookie") === syntheticSessionCookie
          ? { user: syntheticPreviewAdminUser }
          : null,
      hasGrant: (key) =>
        Effect.succeed(
          key.accountId === syntheticPreviewAdminUser.id &&
            key.role === "administrator"
        ),
    });

    const [changes, withdrawals, unreleased] = await withAmbientEnv(
      { WORKSPACE_ADMIN_TRANSPORT: "local" },
      () =>
        runInInstalledPreview(
          preview,
          new Headers({
            cookie: syntheticNoisyCookies,
            "x-deskohub-administration-path": "/cs-CZ/admin",
          }),
          async () => [
            await loadHeldPassChanges(),
            await loadHeldPassWithdrawals(),
            await loadUnreleasedPasses(),
          ]
        )
    );

    expect(changes).toEqual(heldChangesFixture);
    expect(withdrawals).toEqual(heldWithdrawalsFixture);
    expect(unreleased).toEqual(unreleasedPassesFixture);
    expect(connectionCalls).toBe(3);
    expectNoLocalExecution();
    expect(preview.api.forwardedCookies).toEqual([
      syntheticSessionCookie,
      syntheticSessionCookie,
      syntheticSessionCookie,
    ]);
    expect(preview.api.sessionQueries).toEqual([
      { disableRefresh: true, disableCookieCache: true },
      { disableRefresh: true, disableCookieCache: true },
      { disableRefresh: true, disableCookieCache: true },
    ]);
    expect(preview.api.grantLookups).toEqual([
      {
        accountId: customerAccountIdSchema.make(syntheticPreviewAdminUser.id),
        role: "administrator",
      },
      {
        accountId: customerAccountIdSchema.make(syntheticPreviewAdminUser.id),
        role: "administrator",
      },
      {
        accountId: customerAccountIdSchema.make(syntheticPreviewAdminUser.id),
        role: "administrator",
      },
    ]);
    expect(preview.api.handlerCalls).toEqual([
      { rpc: "AdminPasses.listHeldChanges", locale: "cs-CZ" },
      { rpc: "AdminPasses.listHeldWithdrawals", locale: "cs-CZ" },
      { rpc: "AdminPasses.listUnreleased", locale: "cs-CZ" },
    ]);
    expect(preview.api.unexpectedRpcCalls).toEqual([]);
    expect(preview.api.actionLog.actions()).toEqual([]);
    expect(
      preview.world.envelopes.every(
        (envelope) =>
          envelope.bound && envelope.authorized && envelope.privateRequest
      )
    ).toBe(true);
    expectLogsExcludeCredentials();
  });

  test("authenticates afresh per request, isolates sibling previews, and enforces revocations immediately", async () => {
    let ownGranted = true;
    const siblingChanges = {
      ...heldChangesFixture,
      total: 42,
    };
    const ownPreview = await openInstalledPassPreview(own, {
      getSession: async (headers) =>
        headers.get("cookie") === syntheticSessionCookie
          ? { user: syntheticPreviewAdminUser }
          : null,
      hasGrant: () => Effect.succeed(ownGranted),
    });
    const siblingPreview = await openInstalledPassPreview(sibling, {
      getSession: async (headers) =>
        headers.get("cookie") === syntheticSessionCookie
          ? { user: syntheticPreviewAdminUser }
          : null,
      hasGrant: () => Effect.succeed(false),
      listHeldChanges: () => Effect.succeed(siblingChanges),
    });

    const authHeaders = new Headers({
      cookie: syntheticSessionCookie,
      "x-deskohub-administration-path": "/cs-CZ/admin",
    });

    const [ownResult, siblingResult] = await Promise.all([
      runInInstalledPreview(ownPreview, authHeaders, () =>
        pageOutcome(loadHeldPassChanges)
      ),
      runInInstalledPreview(siblingPreview, authHeaders, () =>
        pageOutcome(loadHeldPassChanges)
      ),
    ]);

    expect(ownResult).toEqual({ kind: "ok", value: heldChangesFixture });
    expect(siblingResult).toEqual({ kind: "not-found" });
    expect(siblingPreview.api.handlerCalls).toEqual([]);

    ownGranted = false;
    for (const [, load] of attentionLoaders) {
      expect(
        await runInInstalledPreview(ownPreview, authHeaders, () =>
          pageOutcome(load)
        )
      ).toEqual({ kind: "not-found" });
    }
    expectNoLocalExecution();
  });

  test("redirects signed-out and unverified callers to sign-in on all three loaders without calling local auth or handlers", async () => {
    access.set("administrator");
    const preview = await openInstalledPassPreview(own, {
      getSession: async (headers) =>
        headers.get("cookie") === syntheticSessionCookie
          ? { user: { ...syntheticPreviewAdminUser, emailVerified: false } }
          : null,
      hasGrant: () => Effect.succeed(true),
    });

    const expectedRedirect = {
      kind: "redirect" as const,
      location: `/cs-CZ/auth/sign-in?returnTo=${encodeURIComponent("/cs-CZ/admin")}`,
    };

    for (const headers of [
      new Headers({ "x-deskohub-administration-path": "/cs-CZ/admin" }),
      new Headers({
        cookie: syntheticSessionCookie,
        "x-deskohub-administration-path": "/cs-CZ/admin",
      }),
    ]) {
      for (const [, load] of attentionLoaders) {
        expect(
          await runInInstalledPreview(preview, headers, () => pageOutcome(load))
        ).toEqual(expectedRedirect);
      }
    }

    expect(preview.api.handlerCalls).toEqual([]);
    expect(preview.api.grantLookups).toEqual([]);
    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });

  test("answers 404 for non-administrators, pending-deletion accounts, and review accounts on all three loaders", async () => {
    access.set("administrator");
    const authHeaders = new Headers({
      cookie: syntheticSessionCookie,
      "x-deskohub-administration-path": "/cs-CZ/admin",
    });

    const nonAdmin = await openInstalledPassPreview(own, {
      getSession: async () => ({ user: syntheticPreviewAdminUser }),
      hasGrant: () => Effect.succeed(false),
    });
    const pendingDeletion = await openInstalledPassPreview(own, {
      getSession: async () => ({
        user: {
          ...syntheticPreviewAdminUser,
          deletionRequestedAt: new Date(0),
        },
      }),
      hasGrant: () => Effect.succeed(true),
    });
    const reviewAccount = await openInstalledPassPreview(own, {
      getSession: async () => ({ user: syntheticPreviewAdminUser }),
      hasGrant: () => Effect.succeed(true),
      review: true,
    });

    for (const preview of [nonAdmin, pendingDeletion, reviewAccount]) {
      for (const [, load] of attentionLoaders) {
        expect(
          await runInInstalledPreview(preview, authHeaders, () =>
            pageOutcome(load)
          )
        ).toEqual({ kind: "not-found" });
      }
      expect(preview.api.handlerCalls).toEqual([]);
    }

    expect(nonAdmin.api.grantLookups).toHaveLength(3);
    expect(pendingDeletion.api.forwardedCookies).toEqual([
      syntheticSessionCookie,
      syntheticSessionCookie,
      syntheticSessionCookie,
    ]);
    expect(reviewAccount.api.forwardedCookies).toEqual([
      syntheticSessionCookie,
      syntheticSessionCookie,
      syntheticSessionCookie,
    ]);
    expect(pendingDeletion.api.grantLookups).toEqual([]);
    expect(reviewAccount.api.grantLookups).toEqual([]);
    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });

  test("fails closed when the paired API reports AdminPassesUnavailable or authentication errors", async () => {
    access.set("administrator");
    const authHeaders = new Headers({
      cookie: syntheticSessionCookie,
      "x-deskohub-administration-path": "/cs-CZ/admin",
    });

    const passesUnavailable = await openInstalledPassPreview(own, {
      getSession: async () => ({ user: syntheticPreviewAdminUser }),
      listHeldChanges: () => Effect.fail(new AdminPassesUnavailable()),
      listHeldWithdrawals: () => Effect.fail(new AdminPassesUnavailable()),
      listUnreleased: () => Effect.fail(new AdminPassesUnavailable()),
    });
    const sessionThrows = await openInstalledPassPreview(own, {
      getSession: async () => {
        throw new Error("Synthetic session authority failure");
      },
    });
    const grantFails = await openInstalledPassPreview(own, {
      getSession: async () => ({ user: syntheticPreviewAdminUser }),
      hasGrant: () =>
        Effect.fail(
          new EffectDrizzleQueryError({
            query: "select 1",
            params: [],
            cause: Cause.fail(new Error("Synthetic grant lookup failure")),
          })
        ),
    });

    for (const preview of [passesUnavailable, sessionThrows, grantFails]) {
      for (const [, load] of attentionLoaders) {
        await expectFailedClosed(() =>
          runInInstalledPreview(preview, authHeaders, load)
        );
      }
    }

    expect(passesUnavailable.api.handlerCalls).toHaveLength(3);
    expect(sessionThrows.api.forwardedCookies).toHaveLength(3);
    expect(grantFails.api.grantLookups).toHaveLength(3);
    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });

  test("fails closed when the paired API lacks the pass attention RPCs, even for an unauthenticated visitor", async () => {
    access.set("administrator");
    const records = recordsFor(bindingFor(own));
    const world = bootWorld(own, records);
    const { session } = await openBootSession(
      world,
      world.dependencies,
      conflictingAmbientConfig
    );

    const guestHeaders = new Headers({
      "x-deskohub-administration-path": "/cs-CZ/admin",
    });
    for (const [, load] of attentionLoaders) {
      await expectFailedClosed(() =>
        runInInstalledPreview(
          { session, origin: originOf(own) },
          guestHeaders,
          load
        )
      );
    }

    expect(
      world.envelopes.filter((envelope) => envelope.method === "POST")
    ).toHaveLength(3);
    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });

  test("fails closed on HTTP errors, tampered preview headers, disabled identity provider, closed session, and escaped callbacks", async () => {
    access.set("administrator");
    const authHeaders = new Headers({
      cookie: syntheticSessionCookie,
      "x-deskohub-administration-path": "/cs-CZ/admin",
    });

    const failingStatus = await openInstalledPassPreview(own, {
      getSession: async () => ({ user: syntheticPreviewAdminUser }),
    });
    const statusBase = failingStatus.world.provider.answer;
    failingStatus.world.provider.answer = (request) =>
      request.method === "POST"
        ? Promise.resolve(new Response("synthetic-error", { status: 500 }))
        : statusBase(request);

    const tamperedRevision = await openInstalledPassPreview(own, {
      getSession: async () => ({ user: syntheticPreviewAdminUser }),
    });
    const tamperedBase = tamperedRevision.world.provider.answer;
    tamperedRevision.world.provider.answer = async (request) => {
      const response = await tamperedBase(request);
      if (request.method !== "POST") return response;
      const headers = new Headers(response.headers);
      headers.set(backendRevisionHeader, "0".repeat(40));
      headers.set(
        previewGenerationHeader,
        response.headers.get(previewGenerationHeader) ?? ""
      );
      return new Response(response.body, { status: response.status, headers });
    };

    const deniedIdentity = await openInstalledPassPreview(own, {
      getSession: async () => ({ user: syntheticPreviewAdminUser }),
    });
    deniedIdentity.world.provider.enabled = false;

    for (const preview of [failingStatus, tamperedRevision, deniedIdentity]) {
      for (const [, load] of attentionLoaders) {
        await expectFailedClosed(() =>
          runInInstalledPreview(preview, authHeaders, load)
        );
      }
    }

    expect(
      failingStatus.world.envelopes.filter((e) => e.method === "POST")
    ).toHaveLength(3);
    expect(
      tamperedRevision.world.envelopes.filter((e) => e.method === "POST")
    ).toHaveLength(3);
    expect(
      deniedIdentity.world.stages.filter((stage) => stage === "exchange")
    ).toHaveLength(4);
    expect(deniedIdentity.world.envelopes).toEqual([]);

    const closedMidRequest = await openInstalledPassPreview(own, {
      getSession: async () => ({ user: syntheticPreviewAdminUser }),
    });
    await runInInstalledPreview(closedMidRequest, authHeaders, async () => {
      await closedMidRequest.close();
      for (const [, load] of attentionLoaders) {
        await expectFailedClosed(load);
      }
    });
    expect(closedMidRequest.world.envelopes).toEqual([]);

    const escaped = await openInstalledPassPreview(own, {
      getSession: async () => ({ user: syntheticPreviewAdminUser }),
    });
    let lateRun: (() => Promise<void>) | undefined;
    await runInInstalledPreview(escaped, authHeaders, async () => {
      const gate = Promise.withResolvers<void>();
      const pending = gate.promise.then(async () => {
        for (const [, load] of attentionLoaders) {
          await expectFailedClosed(load);
        }
      });
      lateRun = () => {
        gate.resolve();
        return pending;
      };
    });
    await lateRun?.();
    expect(escaped.world.envelopes).toEqual([]);

    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });

  test("checks the paired release flag before loading pass views without reading the staff inbox or local flags", async () => {
    globalReleaseState = "on";
    const preview = await openInstalledPassPreview(own, {
      getSession: async () => ({ user: syntheticPreviewAdminUser }),
    });
    const authHeaders = new Headers({
      cookie: syntheticSessionCookie,
      "x-deskohub-administration-path": "/cs-CZ/admin/passes",
    });
    const passId = orderIdSchema.make("00000000-0000-4000-8000-000000000055");
    const customerId = Schema.decodeUnknownSync(
      AdministrationDotyposCustomerId
    )("synthetic-customer-1");
    const reservationId = Schema.decodeUnknownSync(
      AdministrationWorkspaceReservationId
    )("synthetic-res-1");

    await runInInstalledPreview(preview, authHeaders, async () => {
      expect(await pageOutcome(loadAdminPasses)).toEqual({ kind: "not-found" });
      expect(await pageOutcome(() => loadAdminPass(passId))).toEqual({
        kind: "not-found",
      });
      expect(await loadAdminCustomerPasses(customerId)).toBeNull();
      expect(await loadReservationPassLinks([reservationId])).toBeUndefined();
    });

    expect(new Set(preview.api.handlerCalls.map(({ rpc }) => rpc))).toEqual(
      new Set(["AdminPasses.getAvailability"])
    );
    expect(preview.api.unexpectedRpcCalls).toEqual([]);
    expectNoLocalExecution();
  });

  test("opens the pass views from the paired API once its passes are released", async () => {
    currentLocale = "en-US";
    globalReleaseState = "off";
    access.set("signed-out");
    let granted = true;
    const preview = await openInstalledPassPreview(own, {
      getSession: async (headers) =>
        headers.get("cookie") === syntheticSessionCookie
          ? { user: syntheticPreviewAdminUser }
          : null,
      hasGrant: () => Effect.succeed(granted),
      passesOpen: () => Effect.succeed(true),
      views: {
        listPasses: () =>
          Effect.succeed({
            passes: [passDetailFixture.pass],
            total: 1,
            hasNextPage: false,
            searchIncomplete: false,
          }),
        getPass: ({ passId }) =>
          Effect.succeed(
            passId === passDetailFixture.pass.id
              ? { kind: "found", pass: passDetailFixture }
              : { kind: "absent" }
          ),
        listCustomerPasses: () =>
          Effect.succeed({
            held: [passDetailFixture.pass],
            boughtForOthers: [],
            spent: [],
          }),
        listReservationPassLinks: ({ reservationIds }) =>
          Effect.succeed(
            reservationIds.map((reservationId) => ({
              reservationId,
              product: "entry-pack" as const,
              passId: passDetailFixture.pass.id,
            }))
          ),
      },
    });
    const { id } = passDetailFixture.pass;
    const customerId = Schema.decodeUnknownSync(
      AdministrationDotyposCustomerId
    )("synthetic-customer-1");
    const reservationId = Schema.decodeUnknownSync(
      AdministrationWorkspaceReservationId
    )("synthetic-res-1");
    const open = <A,>(run: () => Promise<A>, cookie = syntheticSessionCookie) =>
      runInInstalledPreview(
        preview,
        new Headers({
          cookie,
          "x-deskohub-administration-path": "/en-US/admin/passes",
        }),
        run,
        "/en-US/admin/passes"
      );

    const html = await open(async () => {
      expect((await loadAdminPasses()).total).toBe(1);
      expect((await loadAdminCustomerPasses(customerId))?.held).toHaveLength(1);
      expect(await loadReservationPassLinks([reservationId])).toEqual(
        new Map([[reservationId, { product: "entry-pack", passId: id }]])
      );
      expect(
        await pageOutcome(() => loadAdminPass(crypto.randomUUID()))
      ).toEqual({ kind: "not-found" });
      const nodes = await Promise.all([
        AdminPassDetailScreen({ params: Promise.resolve({ passId: id }) }),
        PassChangeAttention({ locale: "en-US" }),
      ]);
      return renderToStaticMarkup(
        <RouteLocaleProvider locale="en-US">
          <AppRouterContext.Provider value={router}>
            {nodes}
          </AppRouterContext.Provider>
        </RouteLocaleProvider>
      );
    });
    // The controls, the staff history, and the attention links all come back.
    expect(html).toContain(m.passActionsCancel({}, { locale: "en-US" }));
    expect(html).toContain("Synthetic staff reason");
    expect(html).toContain(
      "/admin/passes/00000000-0000-4000-8000-000000000011"
    );

    expect(await open(() => pageOutcome(loadAdminPasses), "")).toMatchObject({
      kind: "redirect",
    });
    granted = false;
    expect(await open(() => pageOutcome(loadAdminPasses))).toEqual({
      kind: "not-found",
    });
    expect(preview.api.unexpectedRpcCalls).toEqual([]);
    expectNoLocalExecution();
    expectLogsExcludeCredentials();
  });

  test("renders the three read-only attention widgets from the paired API without enabling pass detail links", async () => {
    currentLocale = "en-US";
    globalReleaseState = "on";
    access.set("signed-out");
    const preview = await openInstalledPassPreview(own, {
      getSession: async (headers) =>
        headers.get("cookie") === syntheticSessionCookie
          ? { user: syntheticPreviewAdminUser }
          : null,
      hasGrant: () => Effect.succeed(true),
    });
    const authHeaders = new Headers({
      cookie: syntheticSessionCookie,
      "x-deskohub-administration-path": "/en-US/admin",
    });

    const [changeHtml, withdrawalHtml, unreleasedHtml] =
      await runInInstalledPreview(
        preview,
        authHeaders,
        async () => {
          const [changeEl, withdrawalEl, unreleasedEl] = await Promise.all([
            PassChangeAttention({ locale: "en-US" }),
            PassWithdrawalAttention({ locale: "en-US" }),
            UnreleasedPassAttention({ locale: "en-US" }),
          ]);
          const render = (node: Awaited<typeof changeEl>) =>
            renderToStaticMarkup(
              <RouteLocaleProvider locale="en-US">{node}</RouteLocaleProvider>
            );
          return [
            render(changeEl),
            render(withdrawalEl),
            render(unreleasedEl),
          ] as const;
        },
        "/en-US/admin"
      );

    expect(changeHtml).toContain("12");
    expect(changeHtml).not.toContain("/admin/passes/");
    expect(changeHtml).toContain(
      "/admin/reservations/00000000-0000-4000-8000-000000000099"
    );
    expect(withdrawalHtml).toContain("9");
    expect(withdrawalHtml).not.toContain("/admin/passes/");
    expect(unreleasedHtml).toContain("7");
    expect(unreleasedHtml).not.toContain("/admin/passes/");
    expect(
      preview.api.handlerCalls.map(({ rpc, locale }) => `${rpc}:${locale}`)
    ).toEqual(
      expect.arrayContaining([
        "AdminPasses.listHeldChanges:en-US",
        "AdminPasses.listHeldWithdrawals:en-US",
        "AdminPasses.listUnreleased:en-US",
      ])
    );
    expectNoLocalExecution();
  });
});

describe("ordinary non-installed pass attention behavior", () => {
  test("preserves local authorization, local queries, and pass flag independence outside installed previews", async () => {
    globalReleaseState = "off";
    const [changes, withdrawals, unreleased] = await withAmbientEnv(
      { WORKSPACE_ADMIN_TRANSPORT: "local" },
      async () => [
        await loadHeldPassChanges(),
        await loadHeldPassWithdrawals(),
        await loadUnreleasedPasses(),
      ]
    );

    expect(changes).toEqual(localHeldChangesFixture);
    expect(withdrawals).toEqual(localHeldWithdrawalsFixture);
    expect(unreleased).toEqual(localUnreleasedPassesFixture);
    expect(access.reads()).toBe(3);
    expect(globalReleaseReads).toBe(0);
    expect(localHeldChangesCalls).toBe(1);
    expect(localHeldWithdrawalsCalls).toBe(1);
    expect(localUnreleasedCalls).toBe(1);
    expect(localDbBuilds).toBe(3);
    expect(localDotyposBuilds).toBe(1);

    access.set("signed-out");
    for (const [, load] of attentionLoaders) {
      expect(await pageOutcome(load)).toEqual({
        kind: "redirect",
        location: `/cs-CZ/auth/sign-in?returnTo=${encodeURIComponent("/cs-CZ/admin")}`,
      });
    }

    access.set("not-administrator");
    for (const [, load] of attentionLoaders) {
      expect(await pageOutcome(load)).toEqual({ kind: "not-found" });
    }
  });

  test("preserves ordinary manual RPC transport and unsupported-method fallback outside installed previews", async () => {
    const manualRpcConfig = ConfigProvider.layer(
      ConfigProvider.fromEnvRecord({
        VERCEL_ENV: "production",
        WORKSPACE_DEPLOYMENT_STAGE: "production",
        WORKSPACE_ADMIN_TRANSPORT: "rpc",
      })
    );
    const rpcCalls: string[] = [];
    let mode: "ok" | "unsupported" | "unavailable" = "ok";

    const { CallerContextLive } = await import("@deskohub/workspace-backend");
    const administrator = Layer.succeed(RequireAdministrator)((effect) =>
      Effect.provideService(effect, CurrentAdministrationCaller, {
        actor: {
          accountId: AdministrationAccountId.make(syntheticPreviewAdminUser.id),
          email: syntheticPreviewAdminUser.email,
        },
        channel: { _tag: "AdminUi" },
      })
    );
    const supportedHandlers = AdminPassesRpcs.toLayer(
      AdminPassesRpcs.of({
        "AdminPasses.getAvailability": () => Effect.die("unused"),
        "AdminPasses.listPasses": () => Effect.die("unused"),
        "AdminPasses.getPass": () => Effect.die("unused"),
        "AdminPasses.listCustomerPasses": () => Effect.die("unused"),
        "AdminPasses.listReservationPassLinks": () => Effect.die("unused"),
        "AdminPasses.changePass": () => Effect.die("unused"),
        "AdminPasses.retryWithdrawal": () => Effect.die("unused"),
        "AdminPasses.listHeldChanges": () =>
          Effect.suspend(() => {
            rpcCalls.push("listAdministrationHeldPassChanges");
            return mode === "unavailable"
              ? Effect.fail(new AdminPassesUnavailable())
              : Effect.succeed(heldChangesFixture);
          }),
        "AdminPasses.listHeldWithdrawals": () =>
          Effect.suspend(() => {
            rpcCalls.push("listAdministrationHeldPassWithdrawals");
            return mode === "unavailable"
              ? Effect.fail(new AdminPassesUnavailable())
              : Effect.succeed(heldWithdrawalsFixture);
          }),
        "AdminPasses.listUnreleased": () =>
          Effect.suspend(() => {
            rpcCalls.push("listAdministrationUnreleasedPasses");
            return mode === "unavailable"
              ? Effect.fail(new AdminPassesUnavailable())
              : Effect.succeed(unreleasedPassesFixture);
          }),
      })
    );
    const supportedServer = HttpRouter.toWebHandler(
      RpcServer.layerHttp({
        group: AdminPassesRpcs,
        path: "/rpc",
        protocol: "http",
        disableFatalDefects: true,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            supportedHandlers,
            administrator,
            CallerContextLive,
            WorkspaceRpcSerialization,
            Logger.layer([])
          )
        )
      ),
      { disableLogger: true }
    );
    const emptyGroup = RpcGroup.make();
    const unsupportedServer = HttpRouter.toWebHandler(
      RpcServer.layerHttp({
        group: emptyGroup,
        path: "/rpc",
        protocol: "http",
        disableFatalDefects: true,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            emptyGroup.toLayer({}),
            WorkspaceRpcSerialization,
            Logger.layer([])
          )
        )
      ),
      { disableLogger: true }
    );
    disposables.push(
      () => supportedServer.dispose(),
      () => unsupportedServer.dispose()
    );

    const fakeFetch = Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        return mode === "unsupported"
          ? unsupportedServer.handler(request)
          : supportedServer.handler(request);
      },
      { preconnect: () => {} }
    );

    const testConnection: typeof WorkspaceRpcConnection.Service = {
      use: (caller, _preview, call) =>
        makeWorkspaceRpcClient().pipe(
          Effect.flatMap(call),
          Effect.scoped,
          Effect.provide(
            Layer.merge(
              layerWorkspaceRpcProtocol({
                url: "https://manual-rpc.example.test",
                authorization: Effect.succeed(Redacted.make("synthetic-token")),
                invalidateAuthorization: () => Effect.void,
              }).pipe(
                Layer.provide(
                  FetchHttpClient.layer.pipe(
                    Layer.provide(
                      Layer.succeed(FetchHttpClient.Fetch, fakeFetch)
                    )
                  )
                )
              ),
              layerCallerContextClient(caller)
            )
          )
        ),
    };

    const runManual = <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.runPromiseExit(
        effect.pipe(
          withWorkspaceRequestContext(
            new Headers({ cookie: syntheticSessionCookie })
          ),
          Effect.provide(manualRpcConfig),
          Effect.provideService(WorkspaceRpcConnection, testConnection)
        )
      );

    expect(await runManual(listAdministrationHeldPassChanges("cs-CZ"))).toEqual(
      Exit.succeed(heldChangesFixture)
    );
    expect(
      await runManual(listAdministrationHeldPassWithdrawals("cs-CZ"))
    ).toEqual(Exit.succeed(heldWithdrawalsFixture));
    expect(
      await runManual(listAdministrationUnreleasedPasses("cs-CZ"))
    ).toEqual(Exit.succeed(unreleasedPassesFixture));
    expect(rpcCalls).toEqual([
      "listAdministrationHeldPassChanges",
      "listAdministrationHeldPassWithdrawals",
      "listAdministrationUnreleasedPasses",
    ]);

    mode = "unsupported";
    expect(await runManual(listAdministrationHeldPassChanges("cs-CZ"))).toEqual(
      Exit.succeed({ total: 0, changes: [] })
    );
    expect(
      await runManual(listAdministrationHeldPassWithdrawals("cs-CZ"))
    ).toEqual(Exit.succeed({ total: 0, withdrawals: [] }));
    expect(
      await runManual(listAdministrationUnreleasedPasses("cs-CZ"))
    ).toEqual(Exit.succeed({ total: 0, passes: [] }));

    mode = "unavailable";
    expect(await runManual(listAdministrationHeldPassChanges("cs-CZ"))).toEqual(
      Exit.fail(new AdminPassesUnavailable())
    );
    expect(
      await runManual(listAdministrationHeldPassWithdrawals("cs-CZ"))
    ).toEqual(Exit.fail(new AdminPassesUnavailable()));
    expect(
      await runManual(listAdministrationUnreleasedPasses("cs-CZ"))
    ).toEqual(Exit.fail(new AdminPassesUnavailable()));
  });
});
