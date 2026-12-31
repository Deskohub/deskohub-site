import "@/shared/testing/workspace-test-env";

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { inMemoryAdministrationActionLog } from "@deskohub/workspace-backend/shared/testing/administration-action-log-fixtures";
import { reportVerdict } from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import {
  CallerAuthenticationUnavailable,
  CallerForbidden,
  CallerUnauthenticated,
} from "@deskohub/workspace-rpc";
import { Context, Effect, Exit, Layer, Predicate, Schema } from "effect";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";
import { testSessionProfile } from "@/features/account/backend/customer-authentication.test-utils";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { AdministrationActionLog } from "@/features/admin-cli/administration-action-log.service";
import { administrationRpcChange } from "@/features/admin-cli/administration-action-record.server";
import { administrationHref } from "@/features/administration/administration-href";
import { m } from "@/features/administration/i18n";
import { reservationCustomerEmailSchema } from "@/features/reservation/reservation-contact";
import { originOf } from "@/shared/rpc/preview-cache-receiver.test-utils";
import {
  conflictingAmbientConfig,
  openScopedSession,
} from "@/shared/rpc/preview-frontend-request.test-utils";
import { runWithPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
import {
  frontendWorld,
  own,
} from "@/shared/rpc/preview-frontend-session.test-utils";
import { AccountRoleGrants } from "../backend/account-role-grants.service";
import { CurrentAdministrator } from "../backend/current-administrator";

const actor = {
  accountId: customerAccountIdSchema.make(crypto.randomUUID()),
  email: reservationCustomerEmailSchema.make(
    testEmailAddress("administrator-local-guard")
  ),
};

const session = {
  ...actor,
  deletionRequested: false,
  ...testSessionProfile,
};

let signedIn = true;
let granted = true;
let accessLayerBuilds = 0;
let sessionReads = 0;
let grantReads = 0;
let connectionCalls = 0;
let headerReads = 0;
let capabilityBuilds = 0;
let queryRuns = 0;
let handlerRuns = 0;
const revalidatedPaths: string[] = [];
const refreshedIds: string[] = [];
const secretReads: string[] = [];

const actionLog = inMemoryAdministrationActionLog();
AdministrationActionLog.Live = actionLog.layer;

const workspaceEnv = await import("@/env");
const trappedEnv = { ...workspaceEnv.env };
for (const name of [
  "NEXI_API_KEY",
  "DOTYPOS_CLIENT_SECRET",
  "VERCEL_AUTOMATION_BYPASS_SECRET",
] as const) {
  Object.defineProperty(trappedEnv, name, {
    get: () => {
      secretReads.push(name);
      return "synthetic-host-secret";
    },
  });
}
mock.module("@/env", () => ({
  ...workspaceEnv,
  env: trappedEnv,
  readAccountingDocumentSnapshotSecrets: () => {
    secretReads.push("ACCOUNTING_SNAPSHOT_SECRETS");
    return {};
  },
}));

mock.module("server-only", () => ({}));
const nextHeaders = await import("next/headers");
mock.module("next/headers", () => ({
  ...nextHeaders,
  cookies: async () => ({ get: () => undefined, getAll: () => [] }),
  headers: async () => {
    headerReads += 1;
    return new Headers({
      referer: "https://deskohub.test/en-US/admin/secrets",
      "x-deskohub-administration-path": "/cs-CZ/admin/secrets",
    });
  },
}));
const nextServer = await import("next/server");
mock.module("next/server", () => ({
  ...nextServer,
  after: () => undefined,
  connection: () => {
    connectionCalls += 1;
    return Promise.resolve();
  },
}));
mock.module("next/root-params", () => ({
  locale: () => Promise.resolve("en-US"),
}));
mock.module("@/features/i18n/server/revalidate-localized-path", () => ({
  revalidateLocalizedPath: (path: string) => {
    revalidatedPaths.push(path);
  },
}));

mock.module(
  "@/features/administrators/server/administrator-access-layer.server",
  () => ({
    administratorAccessLayer: Layer.mergeAll(
      Layer.effect(
        CustomerAuthentication,
        Effect.sync(() => {
          accessLayerBuilds += 1;
          return {
            currentUser: Effect.sync(() => {
              sessionReads += 1;
              return signedIn ? session : null;
            }),
          };
        })
      ),
      Layer.effect(
        AccountRoleGrants,
        Effect.sync(() => {
          accessLayerBuilds += 1;
          return {
            grant: () => Effect.die("unused"),
            revoke: () => Effect.die("unused"),
            has: () =>
              Effect.sync(() => {
                grantReads += 1;
                return granted;
              }),
            lockHeld: () => Effect.die("unused"),
            list: () => Effect.die("unused"),
          };
        })
      )
    ),
  })
);

const { authorizeAdministratorPage, requireAdministratorAuthorization } =
  await import("./administrator-authorization.server");
const {
  AdministrationRecordNotFound,
  defineAdministrationAction,
  runAdministrationPage,
} = await import("./administration-request.server");
const { loadSecrets } = await import("@/features/secrets/admin/secrets.server");

class LocalHostCapability extends Context.Service<
  LocalHostCapability,
  { readonly read: () => string }
>()("@test/LocalHostCapability") {}

const localHostCapabilityLive = Layer.effect(
  LocalHostCapability,
  Effect.gen(function* () {
    capabilityBuilds += 1;
    const administrator = yield* CurrentAdministrator;
    return { read: () => administrator.accountId };
  })
);

const actionSchema = Schema.toStandardSchemaV1(
  Schema.Struct({ reservationId: Schema.NonEmptyString })
);
const failureCopy = {
  timeout: m.administrationActionTimedOut,
  unexpected: m.administrationActionFailedUnexpectedly,
};

const runLocalAction = defineAdministrationAction(
  {
    operation: "test.local-guard-action",
    change: ({ reservationId }) =>
      administrationRpcChange("AdminReservations.settleWithdrawal", {
        reservationId,
      }),
    schema: actionSchema,
    failureCopy,
    capabilities: localHostCapabilityLive,
    revalidates: () => [administrationHref("/[locale]/admin/administrators")],
    refreshes: ({ reservationId }) => {
      refreshedIds.push(reservationId);
    },
  },
  () =>
    Effect.gen(function* () {
      handlerRuns += 1;
      const capability = yield* LocalHostCapability;
      const administrator = yield* CurrentAdministrator;
      yield* reportVerdict("changed");
      return { owner: capability.read(), actorId: administrator.accountId };
    })
);

const runLocalActionWithRefusalData = defineAdministrationAction(
  {
    operation: "test.local-guard-refusal-as-data",
    change: () =>
      administrationRpcChange("AdminAccess.listAdministrators", undefined),
    schema: actionSchema,
    failureCopy,
    capabilities: localHostCapabilityLive,
    unauthorizedResult: { _tag: "Refused" } as const,
    revalidates: () => [administrationHref("/[locale]/admin/administrators")],
  },
  () =>
    Effect.gen(function* (): Effect.fn.Return<
      { readonly _tag: "Done" | "Refused" },
      never,
      LocalHostCapability
    > {
      handlerRuns += 1;
      yield* LocalHostCapability;
      return { _tag: "Done" } as const;
    })
);

const runLocalPage = () =>
  runAdministrationPage(
    "test.local-guard-page",
    Effect.gen(function* () {
      queryRuns += 1;
      const capability = yield* LocalHostCapability;
      const administrator = yield* CurrentAdministrator;
      return { owner: capability.read(), actorId: administrator.accountId };
    }),
    localHostCapabilityLive
  );

const pageOutcome = async <A>(load: () => Promise<A>) => {
  try {
    return { kind: "ok" as const, value: await load() };
  } catch (signal) {
    const digest = Predicate.hasProperty(signal, "digest")
      ? signal.digest
      : undefined;
    if (!Predicate.isString(digest)) throw signal;
    const redirect = /^NEXT_REDIRECT;\w+;(.*);\d+;$/.exec(digest);
    if (redirect) return { kind: "redirect" as const, location: redirect[1] };
    if (digest === "NEXT_HTTP_ERROR_FALLBACK;404") {
      return { kind: "not-found" as const };
    }
    throw signal;
  }
};

const disposables: (() => Promise<void>)[] = [];
const ambientFetch = spyOn(globalThis, "fetch").mockImplementation(
  Object.assign(
    async () => {
      throw new Error("unexpected ambient fetch");
    },
    { preconnect: () => {} }
  )
);

beforeEach(() => {
  signedIn = true;
  granted = true;
  accessLayerBuilds = 0;
  sessionReads = 0;
  grantReads = 0;
  connectionCalls = 0;
  headerReads = 0;
  capabilityBuilds = 0;
  queryRuns = 0;
  handlerRuns = 0;
  revalidatedPaths.length = 0;
  refreshedIds.length = 0;
  secretReads.length = 0;
  actionLog.reset();
  ambientFetch.mockClear();
});

afterEach(async () => {
  await Promise.all(disposables.splice(0).map((dispose) => dispose()));
  expect(ambientFetch).not.toHaveBeenCalled();
});

afterAll(() => {
  ambientFetch.mockRestore();
});

const openInstalledPreview = async () => {
  const world = frontendWorld(own);
  const fixture = await openScopedSession(world);
  disposables.push(async () => {
    await fixture.close();
    await world.dispose();
  });
  return {
    origin: originOf(own),
    session: fixture.session,
    close: fixture.close,
  };
};

const runInInstalledPreview = async <A>(
  preview: Awaited<ReturnType<typeof openInstalledPreview>>,
  path: string,
  run: () => Promise<A>
): Promise<A> => {
  const pending = runWithPreviewFrontendRequest(
    preview.session,
    new Request(`${preview.origin}${path}`),
    run
  );
  if (!pending) throw new Error("expected an active installed preview request");
  return pending;
};

describe("installed preview local administration guard", () => {
  test("refuses active installed preview requests across page loaders, secrets, and Server Actions before touching local auth or capabilities", async () => {
    const preview = await openInstalledPreview();

    const [page, secrets, action, refusalAction, guard] =
      await runInInstalledPreview(preview, "/en-US/admin/secrets", async () => [
        await pageOutcome(runLocalPage),
        await pageOutcome(loadSecrets),
        await runLocalAction({ reservationId: "reservation-1" }),
        await runLocalActionWithRefusalData({ reservationId: "reservation-1" }),
        await Effect.runPromiseExit(requireAdministratorAuthorization),
      ]);

    expect(page).toEqual({ kind: "not-found" });
    expect(secrets).toEqual({ kind: "not-found" });
    expect(action).toHaveProperty("serverError");
    expect(action).not.toHaveProperty("data");
    expect(refusalAction).toEqual({ data: { _tag: "Refused" } });
    expect(guard).toMatchObject(
      Exit.fail({ _tag: "AdministratorUnauthorizedError" })
    );

    expect(connectionCalls).toBe(2);
    expect(accessLayerBuilds).toBe(0);
    expect(sessionReads).toBe(0);
    expect(grantReads).toBe(0);
    expect(capabilityBuilds).toBe(0);
    expect(queryRuns).toBe(0);
    expect(handlerRuns).toBe(0);
    expect(secretReads).toEqual([]);
    expect(actionLog.actions()).toEqual([]);
    expect(revalidatedPaths).toEqual([]);
    expect(refreshedIds).toEqual([]);
  });

  test("refuses signed-out requests inside installed preview scopes with 404 instead of redirecting locally", async () => {
    signedIn = false;
    const preview = await openInstalledPreview();

    const page = await runInInstalledPreview(
      preview,
      "/cs-CZ/admin/secrets",
      () => pageOutcome(authorizeAdministratorPage)
    );

    expect(page).toEqual({ kind: "not-found" });
    expect(connectionCalls).toBe(1);
    expect(accessLayerBuilds).toBe(0);
    expect(sessionReads).toBe(0);
    expect(grantReads).toBe(0);
    expect(headerReads).toBe(0);
  });

  test("refuses expired and closed installed preview scopes without falling back to ambient local auth or secrets", async () => {
    const preview = await openInstalledPreview();

    let latePage: Promise<Awaited<ReturnType<typeof pageOutcome>>> | undefined;
    let lateSecrets:
      | Promise<Awaited<ReturnType<typeof pageOutcome>>>
      | undefined;
    let lateAction:
      | Promise<Awaited<ReturnType<typeof runLocalAction>>>
      | undefined;
    let lateGuard:
      | Promise<
          Exit.Exit<
            Effect.Success<typeof requireAdministratorAuthorization>,
            Effect.Error<typeof requireAdministratorAuthorization>
          >
        >
      | undefined;

    await runInInstalledPreview(preview, "/en-US/admin/secrets", async () => {
      await preview.close();

      expect(await pageOutcome(runLocalPage)).toEqual({ kind: "not-found" });
      expect(await pageOutcome(loadSecrets)).toEqual({ kind: "not-found" });
      const closedAction = await runLocalAction({
        reservationId: "reservation-closed",
      });
      expect(closedAction).toHaveProperty("serverError");
      expect(closedAction).not.toHaveProperty("data");
      expect(
        await Effect.runPromiseExit(requireAdministratorAuthorization)
      ).toMatchObject(Exit.fail({ _tag: "AdministratorUnauthorizedError" }));

      const release = Promise.withResolvers<void>();
      latePage = release.promise.then(() => pageOutcome(runLocalPage));
      lateSecrets = release.promise.then(() => pageOutcome(loadSecrets));
      lateAction = release.promise.then(() =>
        runLocalAction({ reservationId: "reservation-late" })
      );
      lateGuard = release.promise.then(() =>
        Effect.runPromiseExit(requireAdministratorAuthorization)
      );
      queueMicrotask(() => release.resolve());
    });

    expect(await latePage).toEqual({ kind: "not-found" });
    expect(await lateSecrets).toEqual({ kind: "not-found" });
    const settledLateAction = await lateAction;
    expect(settledLateAction).toHaveProperty("serverError");
    expect(settledLateAction).not.toHaveProperty("data");
    expect(await lateGuard).toMatchObject(
      Exit.fail({ _tag: "AdministratorUnauthorizedError" })
    );

    expect(accessLayerBuilds).toBe(0);
    expect(sessionReads).toBe(0);
    expect(grantReads).toBe(0);
    expect(capabilityBuilds).toBe(0);
    expect(queryRuns).toBe(0);
    expect(handlerRuns).toBe(0);
    expect(secretReads).toEqual([]);
    expect(actionLog.actions()).toEqual([]);
    expect(revalidatedPaths).toEqual([]);
    expect(refreshedIds).toEqual([]);
  });

  test("authorizes a verified local administrator normally outside installed preview scope, including under ambient config", async () => {
    expect(await pageOutcome(authorizeAdministratorPage)).toEqual({
      kind: "ok",
      value: actor,
    });
    expect(await pageOutcome(runLocalPage)).toEqual({
      kind: "ok",
      value: { owner: actor.accountId, actorId: actor.accountId },
    });
    expect(await runLocalAction({ reservationId: "reservation-ok" })).toEqual({
      data: { owner: actor.accountId, actorId: actor.accountId },
    });
    expect(
      await Effect.runPromiseExit(
        requireAdministratorAuthorization.pipe(
          Effect.provide(conflictingAmbientConfig)
        )
      )
    ).toEqual(Exit.succeed(actor));

    expect(connectionCalls).toBe(2);
    expect(accessLayerBuilds).toBeGreaterThan(0);
    expect(sessionReads).toBe(4);
    expect(grantReads).toBe(4);
    expect(capabilityBuilds).toBe(2);
    expect(queryRuns).toBe(1);
    expect(handlerRuns).toBe(1);
    expect(actionLog.actions()).toHaveLength(1);
    expect(revalidatedPaths).toEqual(["/admin/administrators"]);
    expect(refreshedIds).toEqual(["reservation-ok"]);
  });

  test("preserves signed-out redirects outside installed preview scope", async () => {
    signedIn = false;

    expect(await pageOutcome(authorizeAdministratorPage)).toEqual({
      kind: "redirect",
      location: `/cs-CZ/auth/sign-in?returnTo=${encodeURIComponent(
        "/cs-CZ/admin/secrets"
      )}`,
    });
    expect(headerReads).toBe(1);
    expect(sessionReads).toBe(1);
    expect(grantReads).toBe(0);
  });
});

describe("operations enabled on an installed administration API", () => {
  const page =
    <E>(read: Effect.Effect<string, E>) =>
    () =>
      runAdministrationPage(
        "test.installed-roster",
        Effect.gen(function* () {
          queryRuns++;
          const service = yield* LocalHostCapability;
          return service.read();
        }),
        localHostCapabilityLive,
        { locale: "cs-CZ", query: () => read }
      );

  const mutate = defineAdministrationAction(
    {
      operation: "test.installed-change",
      change: ({ reservationId }) =>
        administrationRpcChange("AdminReservations.settleWithdrawal", {
          reservationId,
        }),
      schema: actionSchema,
      failureCopy,
      capabilities: localHostCapabilityLive,
      installed: ({ reservationId }, { locale }) =>
        Effect.gen(function* () {
          if (reservationId === "guest")
            return yield* new CallerUnauthenticated();
          if (reservationId === "denied") return yield* new CallerForbidden();
          return { result: reservationId, locale };
        }),
      unauthorizedResult: { result: "refused", locale: "en-US" as const },
      revalidates: () => [administrationHref("/[locale]/admin/administrators")],
      refreshes: ({ reservationId }) => {
        refreshedIds.push(reservationId);
      },
    },
    ({ reservationId }, { locale }) =>
      Effect.gen(function* () {
        handlerRuns++;
        yield* LocalHostCapability;
        yield* reportVerdict("changed");
        return { result: reservationId, locale };
      })
  );

  test("returns the paired page result and handles each caller refusal without the local administrator", async () => {
    const preview = await openInstalledPreview();
    await runInInstalledPreview(
      preview,
      "/cs-CZ/admin/administrators",
      async () => {
        expect(await page(Effect.succeed("paired"))()).toBe("paired");
        expect(
          await pageOutcome(page(Effect.fail(new CallerUnauthenticated())))
        ).toEqual({
          kind: "redirect",
          location: `/cs-CZ/auth/sign-in?returnTo=${encodeURIComponent("/cs-CZ/admin/secrets")}`,
        });
        expect(
          await pageOutcome(page(Effect.fail(new CallerForbidden())))
        ).toEqual({ kind: "not-found" });
        expect(
          await pageOutcome(
            page(Effect.fail(new AdministrationRecordNotFound()))
          )
        ).toEqual({ kind: "not-found" });
        await expect(
          page(Effect.fail(new CallerAuthenticationUnavailable()))()
        ).rejects.toBeDefined();
      }
    );
    expect(connectionCalls).toBe(5);
    expect(queryRuns).toBe(0);
    expect(capabilityBuilds).toBe(0);
    expect(accessLayerBuilds).toBe(0);
    expect(grantReads).toBe(0);
    expect(sessionReads).toBe(0);
  });

  test("validates before a paired action, settles a success once and never uses local audit or refreshes after a refusal", async () => {
    const preview = await openInstalledPreview();
    await runInInstalledPreview(
      preview,
      "/cs-CZ/admin/administrators",
      async () => {
        expect(await mutate({ reservationId: "" })).toHaveProperty(
          "validationErrors"
        );
        expect(await mutate({ reservationId: "paired" })).toEqual({
          data: { result: "paired", locale: "en-US" },
        });
        for (const reservationId of ["guest", "denied"]) {
          expect(await mutate({ reservationId })).toEqual({
            data: { result: "refused", locale: "en-US" },
          });
        }
      }
    );
    expect(actionLog.actions()).toEqual([]);
    expect(revalidatedPaths).toEqual(["/admin/administrators"]);
    expect(refreshedIds).toEqual(["paired"]);
    expect(handlerRuns).toBe(0);
    expect(capabilityBuilds).toBe(0);
    expect(accessLayerBuilds).toBe(0);
    expect(grantReads).toBe(0);
    expect(sessionReads).toBe(0);
  });

  test("a closed preview can never invoke an installed callback or inherit a website actor", async () => {
    const preview = await openInstalledPreview();
    let callbackRuns = 0;
    await runInInstalledPreview(
      preview,
      "/cs-CZ/admin/administrators",
      async () => {
        await preview.close();
        await expect(
          page(
            Effect.sync(() => {
              callbackRuns++;
              return "late";
            })
          )()
        ).rejects.toBeDefined();
        const action = await mutate({ reservationId: "late" });
        expect(action).toHaveProperty("serverError");
        expect(action).not.toHaveProperty("data");
      }
    );
    expect(callbackRuns).toBe(0);
    expect(queryRuns).toBe(0);
    expect(handlerRuns).toBe(0);
    expect(sessionReads).toBe(0);
    expect(accessLayerBuilds).toBe(0);
    expect(capabilityBuilds).toBe(0);
    expect(actionLog.actions()).toEqual([]);
    expect(revalidatedPaths).toEqual([]);
    expect(refreshedIds).toEqual([]);
  });
});
