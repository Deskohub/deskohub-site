import { testEmailAddress } from "@deskohub/test-email";
import "@/shared/testing/workspace-test-env";

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { previewApiRoutes } from "@deskohub/workspace-cloud-run/preview-api-routes";
import { previewRpcPath } from "@deskohub/workspace-cloud-run/preview-generation";
import {
  type AccountPage,
  AccountPageRpcs,
  Caller,
  CallerContext,
  decodeCallerHeaders,
  RequireAccountPageHost,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Redacted, Schema } from "effect";
import { HttpRouter } from "effect/http";
import { RpcServer } from "effect/rpc";
import {
  AccountAvatarReleaseGate,
  PasskeyReleaseGate,
} from "@/features/account/backend/account-release-gates";
import { CustomerAgentConnections } from "@/features/account/backend/auth/customer-agent-connections.service";
import { CustomerPasskeys } from "@/features/account/backend/auth/customer-passkeys.service";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import {
  type CustomerAccountSession,
  CustomerAuthentication,
} from "@/features/account/backend/customer-authentication.service";
import { testSessionProfile } from "@/features/account/backend/customer-authentication.test-utils";
import { CustomerAvatarService } from "@/features/account/backend/customer-avatar.service";
import { CustomerProfileService } from "@/features/account/backend/customer-profile.service";
import { CustomerReservationHistoryService } from "@/features/account/backend/customer-reservation-history.service";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { WorkspaceFeatureFlagServiceMock } from "@/features/feature-flags/backend/workspace-feature-flag.service.mock";
import { ReferralServiceMock } from "@/features/referrals/referral.service.mock";
import { ReferralReleaseGate } from "@/features/referrals/referral-release-gate";
import { RememberedReferral } from "@/features/referrals/remembered-referral.service";
import { ReferralSignupIntentRepository } from "@/features/referrals/signup-intent.repository";
import { dotyposCustomerIdSchema } from "@/features/reservation/dotypos-customer";
import { reservationCustomerEmailSchema } from "@/features/reservation/reservation-contact";
import { NoReviewAccounts } from "@/features/review-accounts/backend/review-accounts.repository.mock";
import {
  originOf,
  syntheticDatabaseUrl,
} from "@/shared/rpc/preview-cache-receiver.test-utils";
import { openScopedSession } from "@/shared/rpc/preview-frontend-request.test-utils";
import { runWithPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
import {
  frontendWorld,
  own,
} from "@/shared/rpc/preview-frontend-session.test-utils";
import { apiEnv } from "@/shared/rpc/preview-frontend-startup.test-utils";
import type { AccountPageLayers } from "./account-page-capabilities.server";

const customerEmail = testEmailAddress("ada");
const accountId = Schema.decodeSync(customerAccountIdSchema)("auth-account-1");
const dotyposCustomerId = Schema.decodeSync(dotyposCustomerIdSchema)("60111");
const activeSession = {
  accountId,
  email: Schema.decodeSync(reservationCustomerEmailSchema)(customerEmail),
  deletionRequested: false,
  ...testSessionProfile,
} satisfies CustomerAccountSession;

const profile = {
  firstName: "Ada",
  lastName: "Lovelace",
  phone: null,
  billing: null,
} as const;

const emptyHistory = {
  kind: "available",
  groups: { current: [], past: [], unavailable: [] },
} as const;

const callerLayer = Layer.succeed(CallerContext)((effect, { headers }) =>
  decodeCallerHeaders(headers).pipe(
    Effect.flatMap((value) => Effect.provideService(effect, Caller, value))
  )
);

const disposables: (() => Promise<void>)[] = [];

const openPreviewWithAccountApi = async (
  respond: () => AccountPage | Response
) => {
  const world = frontendWorld(own);
  let apiCalls = 0;
  let customResponse: Response | undefined;
  let pageAnswer: AccountPage = { kind: "unavailable" };

  const handlers = AccountPageRpcs.toLayer({
    "Account.agentSession": () =>
      Effect.die("Unexpected assistant session read"),
    "Account.agentConsent": () =>
      Effect.die("Unexpected assistant consent read"),
    "Account.reservationCheckout": () =>
      Effect.die("Unexpected reservation checkout read"),
    "Account.page": () =>
      Effect.succeed({
        result: pageAnswer,
        invalidated: [],
      }),
  });
  const routes = previewApiRoutes(
    {
      expected: own,
      env: apiEnv(own),
      databaseUrl: Redacted.make(syntheticDatabaseUrl),
    },
    (path) =>
      RpcServer.layerHttp({
        group: AccountPageRpcs,
        path,
        protocol: "http",
        disableFatalDefects: true,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            callerLayer,
            Layer.succeed(RequireAccountPageHost, (call) => call),
            handlers,
            WorkspaceRpcSerialization
          )
        )
      )
  );
  const accountApi = HttpRouter.toWebHandler(routes, { disableLogger: true });
  world.provider.answer = async (request: Request) => {
    if (
      request.method === "POST" &&
      new URL(request.url).pathname === previewRpcPath
    ) {
      apiCalls += 1;
      const outcome = respond();
      if (outcome instanceof Response) {
        customResponse = outcome;
        return customResponse;
      }
      pageAnswer = outcome;
      return accountApi.handler(request);
    }
    return world.api.api.handler(request);
  };

  const fixture = await openScopedSession(world);
  disposables.push(async () => {
    await fixture.close();
    await accountApi.dispose();
    await world.dispose();
  });

  return {
    origin: originOf(own),
    session: fixture.session,
    close: fixture.close,
    apiCalls: () => apiCalls,
  };
};

const runInInstalledPreview = async <A>(
  preview: Awaited<ReturnType<typeof openPreviewWithAccountApi>>,
  run: () => Promise<A>
): Promise<A> => {
  const pending = runWithPreviewFrontendRequest(
    preview.session,
    new Request(`${preview.origin}/en-US/account`),
    run
  );
  if (pending === undefined) {
    throw new Error("Expected installed preview request scope to open");
  }
  return await pending;
};

const runInStalePreviewContinuation = async <A>(
  preview: Awaited<ReturnType<typeof openPreviewWithAccountApi>>,
  run: () => Promise<A>
): Promise<A> => {
  const trigger = Promise.withResolvers<void>();
  let continuation: Promise<A> | undefined;
  await runInInstalledPreview(preview, async () => {
    continuation = trigger.promise.then(() => run());
  });
  trigger.resolve();
  if (continuation === undefined) {
    throw new Error("Expected stale preview continuation to be scheduled");
  }
  return await continuation;
};

const localAccountPageLayers = (): AccountPageLayers => {
  const disabledFlag = WorkspaceFeatureFlagServiceMock({
    isEnabled: () => Effect.succeed(false),
  });
  const enabledFlag = WorkspaceFeatureFlagServiceMock({
    isEnabled: () => Effect.succeed(true),
  });

  return {
    authentication: Layer.mock(CustomerAuthentication, {
      currentUser: Effect.succeed(activeSession),
    }),
    currentAccount: Layer.mock(CurrentCustomerAccount, {
      resolve: Effect.succeed({
        kind: "linked",
        session: activeSession,
        reviewMarker: "absent",
        account: { accountId, dotyposCustomerId },
        autoLinked: false,
      } as const),
    }),
    profile: Layer.mock(CustomerProfileService, {
      load: () => Effect.succeed(profile),
    }),
    avatar: Layer.mock(CustomerAvatarService, {
      lookup: () =>
        Effect.succeed({
          url: "https://res.cloudinary.test/v5/local-avatar",
          version: 5,
        }),
    }),
    referrals: ReferralServiceMock({}),
    signupIntents: Layer.mock(ReferralSignupIntentRepository, {
      find: () => Effect.succeed(undefined),
    }),
    reviewAccounts: NoReviewAccounts,
    passkeys: Layer.mock(CustomerPasskeys, {
      list: Effect.succeed([]),
    }),
    assistants: Layer.mock(CustomerAgentConnections, {
      list: Effect.succeed([]),
    }),
    history: Layer.mock(CustomerReservationHistoryService, {
      load: () => Effect.succeed(emptyHistory),
    }),
    referralRelease: ReferralReleaseGate.fromDecision(false),
    rememberedReferral: RememberedReferral.inMemory({}).pipe(
      Layer.provide(Layer.mock(CurrentCustomerAccount, {}))
    ),
    passkeyRelease: PasskeyReleaseGate.Default.pipe(
      Layer.provide(disabledFlag)
    ),
    avatarRelease: AccountAvatarReleaseGate.Default.pipe(
      Layer.provide(enabledFlag)
    ),
  };
};

describe("loadCustomerAccountPage avatar routing", () => {
  let originalNextHeaders: typeof import("next/headers");
  let originalNextServer: typeof import("next/server");
  let originalNextCache: typeof import("next/cache");
  let originalGlobalRelease: typeof import("@/features/feature-flags/backend/global-release.server");
  let originalCapabilities: typeof import("./account-page-capabilities.server");
  let loadCustomerAccountPage: typeof import("./page-data.server").loadCustomerAccountPage;

  let cookieHeader: string | undefined;
  let localCapabilitiesCalls = 0;

  beforeAll(async () => {
    originalNextHeaders = { ...(await import("next/headers")) };
    originalNextServer = { ...(await import("next/server")) };
    originalNextCache = { ...(await import("next/cache")) };
    originalGlobalRelease = {
      ...(await import(
        "@/features/feature-flags/backend/global-release.server"
      )),
    };
    originalCapabilities = {
      ...(await import("./account-page-capabilities.server")),
    };

    const emptyCookieStore = {
      get: () => undefined,
      getAll: () => [],
      has: () => false,
    };
    mock.module("next/headers", () => ({
      ...originalNextHeaders,
      cookies: async () => emptyCookieStore,
      headers: async () =>
        new Headers(cookieHeader ? { cookie: cookieHeader } : undefined),
    }));
    mock.module("next/server", () => ({
      ...originalNextServer,
      after: () => undefined,
      connection: () => Promise.resolve(),
    }));
    mock.module("next/cache", () => ({
      ...originalNextCache,
      revalidatePath: () => undefined,
      revalidateTag: () => undefined,
      updateTag: () => undefined,
    }));
    mock.module(
      "@/features/feature-flags/backend/global-release.server",
      () => ({
        ...originalGlobalRelease,
        loadGlobalRelease: mock(async () => "off" as const),
      })
    );
    mock.module("./account-page-capabilities.server", () => ({
      ...originalCapabilities,
      accountPageCapabilities: (layers: AccountPageLayers) => {
        localCapabilitiesCalls += 1;
        return originalCapabilities.accountPageCapabilities(
          layers === originalCapabilities.liveAccountPageLayers
            ? localAccountPageLayers()
            : layers
        );
      },
    }));

    ({ loadCustomerAccountPage } = await import("./page-data.server"));
  });

  afterAll(() => {
    mock.module("next/headers", () => originalNextHeaders);
    mock.module("next/server", () => originalNextServer);
    mock.module("next/cache", () => originalNextCache);
    mock.module(
      "@/features/feature-flags/backend/global-release.server",
      () => originalGlobalRelease
    );
    mock.module(
      "./account-page-capabilities.server",
      () => originalCapabilities
    );
  });

  beforeEach(() => {
    cookieHeader = "better-auth.session_token=synthetic-session-token";
    localCapabilitiesCalls = 0;
  });

  afterEach(async () => {
    await Promise.all(disposables.splice(0).map((dispose) => dispose()));
  });

  test.each([
    {
      label: "an existing avatar",
      wireAvatar: {
        kind: "available",
        avatar: { url: "https://res.cloudinary.test/v7/a", version: 7 },
      } as const,
      expectedAvatar: {
        kind: "available",
        avatar: { url: "https://res.cloudinary.test/v7/a", version: 7 },
        directUpload: true,
      } as const,
    },
    {
      label: "an empty initials avatar",
      wireAvatar: {
        kind: "available",
        avatar: null,
      } as const,
      expectedAvatar: {
        kind: "available",
        avatar: null,
        directUpload: true,
      } as const,
    },
  ])(
    "marks directUpload on the verified installed API path for $label",
    async ({ wireAvatar, expectedAvatar }) => {
      const preview = await openPreviewWithAccountApi(() => ({
        kind: "linked",
        email: customerEmail,
        deletion: "offered",
        assistants: [],
        profile,
        avatar: wireAvatar,
        referralsEnabled: false,
        history: emptyHistory,
      }));

      const state = await runInInstalledPreview(preview, () =>
        loadCustomerAccountPage()
      );

      expect(state).toEqual({
        kind: "linked",
        email: customerEmail,
        deletion: "offered",
        assistants: [],
        profile,
        avatar: expectedAvatar,
        referralsEnabled: false,
        history: emptyHistory,
      });
      expect(preview.apiCalls()).toBe(1);
      expect(localCapabilitiesCalls).toBe(0);
    }
  );

  test("keeps a hidden/withheld avatar free of directUpload on the installed API path", async () => {
    const preview = await openPreviewWithAccountApi(() => ({
      kind: "linked",
      email: customerEmail,
      deletion: "offered",
      assistants: [],
      profile,
      avatar: { kind: "hidden" },
      referralsEnabled: false,
      history: emptyHistory,
    }));

    const state = await runInInstalledPreview(preview, () =>
      loadCustomerAccountPage()
    );

    expect(state).toEqual({
      kind: "linked",
      email: customerEmail,
      deletion: "offered",
      assistants: [],
      profile,
      avatar: { kind: "hidden" },
      referralsEnabled: false,
      history: emptyHistory,
    });
    expect(state.kind === "linked" && "directUpload" in state.avatar).toBe(
      false
    );
    expect(preview.apiCalls()).toBe(1);
    expect(localCapabilitiesCalls).toBe(0);
  });

  test.each<AccountPage>([
    {
      kind: "completion-required",
      email: customerEmail,
      deletion: "offered",
      referralsEnabled: false,
    },
    {
      kind: "support-required",
      email: customerEmail,
      deletion: "offered",
    },
    {
      kind: "review-account",
      email: customerEmail,
      deletion: "withheld",
      history: emptyHistory,
    },
    {
      kind: "deletion-pending",
      email: customerEmail,
      deletion: "pending",
    },
    {
      kind: "authenticated-unavailable",
      email: customerEmail,
      deletion: "offered",
    },
    { kind: "unauthenticated" },
    { kind: "unavailable" },
  ])("preserves $kind state without adding an avatar", async (wirePage) => {
    const preview = await openPreviewWithAccountApi(() => wirePage);

    const state = await runInInstalledPreview(preview, () =>
      loadCustomerAccountPage()
    );

    expect<AccountPage | typeof state>(state).toEqual(wirePage);
    expect(state).not.toHaveProperty("avatar");
    expect(preview.apiCalls()).toBe(1);
    expect(localCapabilitiesCalls).toBe(0);
  });

  test("returns unauthenticated without calling the API or local providers when no session cookie is present in an installed preview", async () => {
    cookieHeader = undefined;
    const preview = await openPreviewWithAccountApi(() => {
      throw new Error("should not call API without a session cookie");
    });

    const state = await runInInstalledPreview(preview, () =>
      loadCustomerAccountPage()
    );

    expect(state).toEqual({ kind: "unauthenticated" });
    expect(preview.apiCalls()).toBe(0);
    expect(localCapabilitiesCalls).toBe(0);
  });

  test("returns unavailable without touching ordinary local providers on closed, invalidated, unavailable, or malformed installed API responses", async () => {
    const unavailablePreview = await openPreviewWithAccountApi(
      () => new Response(null, { status: 503 })
    );
    expect(
      await runInInstalledPreview(unavailablePreview, () =>
        loadCustomerAccountPage()
      )
    ).toEqual({ kind: "unavailable" });
    expect(unavailablePreview.apiCalls()).toBe(1);

    const malformedPreview = await openPreviewWithAccountApi(
      () =>
        new Response("not-valid-rpc-json", {
          status: 200,
          headers: { "content-type": "application/json" },
        })
    );
    expect(
      await runInInstalledPreview(malformedPreview, () =>
        loadCustomerAccountPage()
      )
    ).toEqual({ kind: "unavailable" });
    expect(malformedPreview.apiCalls()).toBe(1);

    const stalePreview = await openPreviewWithAccountApi(() => ({
      kind: "linked",
      email: customerEmail,
      deletion: "offered",
      assistants: [],
      profile,
      avatar: { kind: "available", avatar: null },
      referralsEnabled: false,
      history: emptyHistory,
    }));
    expect(
      await runInStalePreviewContinuation(stalePreview, () =>
        loadCustomerAccountPage()
      )
    ).toEqual({ kind: "unavailable" });
    expect(stalePreview.apiCalls()).toBe(0);

    expect(
      await runInInstalledPreview(stalePreview, async () => {
        await stalePreview.close();
        return await loadCustomerAccountPage();
      })
    ).toEqual({ kind: "unavailable" });
    expect(stalePreview.apiCalls()).toBe(0);
    expect(localCapabilitiesCalls).toBe(0);
  });

  test("keeps the ordinary local page free of directUpload outside any preview scope", async () => {
    const state = await loadCustomerAccountPage();

    expect(state).toEqual({
      kind: "linked",
      email: customerEmail,
      deletion: "offered",
      assistants: [],
      profile,
      avatar: {
        kind: "available",
        avatar: {
          url: "https://res.cloudinary.test/v5/local-avatar",
          version: 5,
        },
      },
      referralsEnabled: false,
      referrals: undefined,
      history: emptyHistory,
    });
    expect(state.kind === "linked" && "directUpload" in state.avatar).toBe(
      false
    );
    expect(localCapabilitiesCalls).toBe(1);
  });
});
