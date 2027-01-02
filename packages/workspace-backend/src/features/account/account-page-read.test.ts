import { describe, expect, test } from "bun:test";
import {
  DotyposCustomerIdSchema,
  DotyposCustomerSchema,
  DotyposReservationSchema,
  DotyposService,
} from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { testEmailAddress } from "@deskohub/test-email";
import { ReferralCode } from "@deskohub/workspace-customer-api/referral-code";
import type { PostHogFeatureFlagKey } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import {
  AccountPageRpcs,
  Caller,
  layerCallerContextClient,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Schema } from "effect";
import { RpcSerialization, RpcTest } from "effect/rpc";
import { makeRecordingAdvisoryLock } from "../../db/postgres-advisory-lock.test-utils";
import { makeRecordingWorkspaceDatabase } from "../../db/recording-database.test-utils";
import { previewExternalProviders } from "../../shared/preview-external-providers";
import { makePreviewHarness } from "../../shared/preview-external-providers.test-utils";
import {
  bindingFor,
  configured,
  runtimeFor,
  runtimeSettingsFor,
} from "../../shared/preview-runtime.test-utils";
import { StandaloneBackendHost } from "../../standalone-backend-host";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import { workspaceCheckoutCustomerNetworkDetails } from "../checkout/backend/fulfillment/network-details.service";
import { checkoutAccountAuthentication } from "../checkout/checkout-discount-runtime";
import { forbidCheckoutNetwork } from "../checkout/checkout-payment-host.test-utils";
import { onlyReleased } from "../feature-flags/backend/fixed-release-switches.test-utils";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { readAccountPage } from "./account-page-read";
import { AccountPageRpcHandlers } from "./account-page-rpc-handlers";
import { ContainerAccountReaders } from "./auth/container-auth";
import { WorkspaceSessionAuthority } from "./auth/rpc-session";

forbidCheckoutNetwork();

const customerId = DotyposCustomerIdSchema.make("60111");
const orderId = "synthetic-order-1878";
const referralCode = ReferralCode.make("SYNTHETIC1878");
const promotionCodeId = "0c6f7c38-55bb-4a6e-9d2e-0b8f3b5e7a11";
const createdAt = new Date("2026-01-01T00:00:00Z");
const publicOrigin = "https://account-page.example.test";

const sessionCookie = (login: string) =>
  `__Secure-better-auth.session_token=${login}`;

const loginOf = (headers: Headers) =>
  headers.get("cookie")?.split("session_token=")[1]?.split(";")[0] ?? "";

const userOf = (login: string) => ({
  id: `account-${login}`,
  email: testEmailAddress(`account-page-${login}`),
  emailVerified: true,
  name: "",
  createdAt,
  updatedAt: createdAt,
});

const caller = (
  overrides: Partial<typeof Caller.Service> = {}
): typeof Caller.Service => ({
  correlationId: crypto.randomUUID(),
  locale: "cs-CZ",
  clientAddress: Option.none(),
  userAgent: Option.none(),
  ...overrides,
});

const signedIn = (login: string) => caller({ cookie: sessionCookie(login) });

type HostOptions = {
  readonly released?: readonly PostHogFeatureFlagKey[];
  /** The account's review marker. */
  readonly review?: boolean;
  /** Whether the account awaits deletion. */
  readonly deletionRequested?: boolean;
  /** The account has no Dotypos customer yet. */
  readonly unlinked?: boolean;
  /** A paid, confirmed booking the account of this login made. */
  readonly bookedBy?: string;
  readonly getSession?: (login: string) => Promise<never>;
  readonly listPasskeys?: () => Promise<unknown>;
  readonly dotypos?: false;
  readonly role?: "ordinary" | "api" | "tasks-worker";
  readonly runtimePr?: number;
};

/** The history's booking list, whose select list holds subqueries of its own. */
const isHistoryList = (sql: string) => sql.includes('"pass_id" is not null');

const bookingRow = (login: string) => [
  orderId,
  customerId,
  `account-${login}`,
  "7001",
  { kind: "office", seats: 3, dayCount: 1 },
  "confirmed",
  "paid",
  "fulfilled",
  false,
  false,
  null,
  null,
  false,
  null,
];

/** A booking under way, whose door code a history that resolves codes shows. */
const startedAt = Temporal.Now.instant().subtract({ hours: 1 });

/** A verified installed preview API with its own synthetic data. */
const installedHost = async (prNumber: number, options: HostOptions = {}) => {
  const database = await makeRecordingWorkspaceDatabase((sql) => {
    if (isHistoryList(sql)) {
      return options.bookedBy ? [bookingRow(options.bookedBy)] : [];
    }
    const selected = sql.slice(0, sql.indexOf(" from "));
    const from = sql.slice(sql.indexOf(" from "));
    if (from.startsWith(' from "customer_accounts"')) {
      if (from.includes('"review"')) return options.review ? [["review"]] : [];
      return selected.includes('"dotypos_customer_id"') && !options.unlinked
        ? [[customerId]]
        : [];
    }
    if (from.startsWith(' from "auth"."user"')) {
      return [[testEmailAddress("login"), null]];
    }
    if (from.startsWith(' from "referral_codes"')) {
      return selected.includes('"enabled"')
        ? [[promotionCodeId, "60222", "account-referrer", true, null, null]]
        : [[referralCode]];
    }
    return [];
  });
  const lock = makeRecordingAdvisoryLock();
  const role = options.role === "tasks-worker" ? "tasks-worker" : "api";
  const runtime = runtimeFor(prNumber, role);
  const { calendar, calendarResources } = makePreviewHarness(`pr-${prNumber}`);
  const dotyposRequests: string[] = [];
  const { service } = makeInMemoryDotypos(
    {
      customers: [
        Schema.decodeUnknownSync(DotyposCustomerSchema)({
          id: customerId,
          _cloudId: "synthetic-cloud",
          firstName: `Customer ${prNumber}`,
          points: "0",
          flags: "0",
          display: true,
          deleted: false,
        }),
      ],
      reservations: options.bookedBy
        ? [
            Schema.decodeUnknownSync(DotyposReservationSchema)({
              id: "7001",
              _branchId: "branch",
              _cloudId: "synthetic-cloud",
              _customerId: customerId,
              startDate: startedAt.toString(),
              endDate: startedAt.add({ hours: 8 }).toString(),
              seats: "3",
              status: "CONFIRMED",
            }),
          ]
        : [],
    },
    {
      onRequest: ({ operation }) =>
        Effect.sync(() => {
          dotyposRequests.push(operation);
        }),
    }
  );
  const readerHeaders: (readonly [string, string])[][] = [];
  const recorded = (headers: Headers) => {
    readerHeaders.push([...headers.entries()]);
    return loginOf(headers);
  };
  const services = Layer.mergeAll(
    database.layer,
    lock.layer,
    ReviewAccounts.Default.pipe(Layer.provide(database.layer)),
    Layer.succeed(WorkspaceSessionAuthority, {
      getSession: async ({ headers }) => {
        const login = loginOf(headers);
        if (options.getSession) return options.getSession(login);
        return {
          user: {
            ...userOf(login),
            ...(options.deletionRequested && {
              deletionRequestedAt: createdAt,
            }),
          },
        };
      },
    }),
    Layer.succeed(
      ContainerAccountReaders,
      ContainerAccountReaders.fromAuthority(
        {
          listPasskeys: async ({ headers }) => {
            const id = recorded(headers);
            return options.listPasskeys?.() ?? [{ id, createdAt }];
          },
          getOAuthConsents: async ({ headers }) => [
            {
              id: recorded(headers),
              clientId: "assistant",
              scopes: [],
              createdAt,
            },
          ],
        },
        { find: () => Effect.succeedNone }
      )
    ),
    // The process's own switches, which an installed host must not read.
    onlyReleased(
      "account_avatars",
      "login_passkeys",
      "online_withdrawal",
      "referrals"
    ),
    options.role === "ordinary"
      ? Layer.empty
      : previewExternalProviders({
          binding: bindingFor(runtime),
          role,
          calendar,
          calendarResources,
          ...(options.dotypos !== false && {
            dotypos: Layer.succeed(DotyposService, {
              ...service,
              findCustomer: () =>
                Effect.succeed({ _tag: "NotFound", matches: [] } as const),
            }),
          }),
        }),
    configured({
      ...runtimeSettingsFor(runtimeFor(options.runtimePr ?? prNumber, role)),
      WORKSPACE_PUBLIC_ORIGIN: publicOrigin,
      POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify(
        Object.fromEntries((options.released ?? []).map((key) => [key, true]))
      ),
    })
  );
  const layer = StandaloneBackendHost.pipe(Layer.provideMerge(services));
  return {
    database,
    dotyposRequests,
    layer,
    readerHeaders,
    read: (
      who: typeof Caller.Service,
      input: Parameters<typeof readAccountPage>[0] = {}
    ) =>
      Effect.runPromise(
        readAccountPage(input).pipe(
          Effect.provideService(Caller, who),
          Effect.provide(layer)
        )
      ),
  };
};

const emptyHistory = {
  kind: "available",
  groups: { current: [], past: [], unavailable: [] },
};

describe("without a readable session", () => {
  test("a signed-out caller reads no account data", async () => {
    const host = await installedHost(1901, { released: ["referrals"] });
    expect(
      await host.read(
        caller({ cookie: "__Host-workspace-marketing-pending=1" }),
        { referralCode }
      )
    ).toEqual({ kind: "unauthenticated" });
    expect(host.database.statements).toEqual([]);
    expect(host.dotyposRequests).toEqual([]);
    expect(host.readerHeaders).toEqual([]);
  });

  test("a session authority that fails leaves the account unavailable", async () => {
    const host = await installedHost(1902, {
      released: ["login_passkeys"],
      getSession: () => Promise.reject(new Error("synthetic outage")),
    });
    expect(await host.read(signedIn("ada"))).toEqual({ kind: "unavailable" });
    expect(host.dotyposRequests).toEqual([]);
    expect(host.readerHeaders).toEqual([]);
  });
});

describe("a linked account", () => {
  test("loads its profile, sign-in methods, assistants and history", async () => {
    const host = await installedHost(1911, { released: ["login_passkeys"] });
    const page = await host.read(signedIn("ada"));
    expect(page).toMatchObject({
      kind: "linked",
      email: userOf("ada").email,
      profile: { firstName: "Customer 1911" },
      avatar: { kind: "hidden" },
      referralsEnabled: false,
      deletion: "offered",
      passkeys: { accountId: "account-ada", passkeys: [{ id: "ada" }] },
      assistants: [{ id: "ada" }],
      history: emptyHistory,
    });
    expect(page).not.toHaveProperty("rememberedReferralCodeUsed");
  });

  test("links its referral summary at the installed host's origin", async () => {
    const host = await installedHost(1912, { released: ["referrals"] });
    expect(await host.read(signedIn("ada"))).toMatchObject({
      kind: "linked",
      referralsEnabled: true,
      referrals: {
        summary: { code: referralCode, inviteeCount: 0 },
        shareUrl: `${publicOrigin}/account?ref=${referralCode}`,
      },
    });
  });

  test("shows an unreadable avatar as available through the backend only", async () => {
    // No media account is configured on this host.
    const host = await installedHost(1913, { released: ["account_avatars"] });
    expect(await host.read(signedIn("ada"))).toMatchObject({
      kind: "linked",
      avatar: { kind: "available", avatar: null },
    });
    expect(await host.read(signedIn("ada"))).not.toHaveProperty(
      "avatar.directUpload"
    );
  });

  test.each([
    { released: true, prNumber: 1914 },
    { released: false, prNumber: 1915 },
  ])(
    "shows a booking's on-site details, and its withdrawal only while released ($released)",
    async ({ released, prNumber }) => {
      const host = await installedHost(prNumber, {
        bookedBy: "ada",
        released: released ? ["online_withdrawal"] : [],
      });
      const page = await host.read(signedIn("ada"));
      if (page.kind !== "linked" || page.history.kind !== "available") {
        throw new Error("expected a linked account with its history");
      }
      const [booking] = page.history.groups.current;
      expect(booking).toMatchObject({
        workspaceReservationId: orderId,
        status: "confirmed",
        onSite: { network: workspaceCheckoutCustomerNetworkDetails },
      });
      expect(booking?.withdrawal !== undefined).toBe(released);
      // The page never issues or reads a door code.
      expect(booking).not.toHaveProperty("todayAccess");
      expect(
        host.database.statements.filter(
          ({ sql }) =>
            sql.includes('"reservation_access') && !isHistoryList(sql)
        )
      ).toEqual([]);
    }
  );
});

describe("the other signed-in states", () => {
  test("an account without a profile gets the remembered code while it is usable", async () => {
    const host = await installedHost(1923, {
      unlinked: true,
      released: ["referrals"],
    });
    const prefilled = await host.read(signedIn("ada"), {
      referralCode: ` ${referralCode.toLowerCase()} `,
    });
    expect(prefilled).toMatchObject({
      kind: "completion-required",
      referralsEnabled: true,
      referralCode,
    });
    // It authored no booking, so it shows no history.
    expect(prefilled).not.toHaveProperty("history");
    expect(
      await host.read(signedIn("ada"), { referralCode: "account-grace" })
    ).toMatchObject({
      kind: "completion-required",
      email: userOf("ada").email,
    });
  });

  test("a withheld referral program ignores the remembered code", async () => {
    const host = await installedHost(1924, { unlinked: true });
    const page = await host.read(signedIn("ada"), { referralCode });
    expect(page).toMatchObject({
      kind: "completion-required",
      referralsEnabled: false,
    });
    expect(page).not.toHaveProperty("referralCode");
  });

  test("a review account shows its sandbox without passkeys or deletion", async () => {
    const host = await installedHost(1921, {
      review: true,
      released: ["login_passkeys", "referrals"],
    });
    const page = await host.read(signedIn("reviewer"), { referralCode });
    expect(page).toMatchObject({
      kind: "review-account",
      deletion: "withheld",
      assistants: [{ id: "reviewer" }],
      history: { kind: "available" },
    });
    expect(page).not.toHaveProperty("passkeys");
    expect(host.dotyposRequests).toEqual([]);
  });

  test("an account awaiting deletion shows neither history nor assistants", async () => {
    const host = await installedHost(1922, {
      deletionRequested: true,
      released: ["login_passkeys"],
    });
    const page = await host.read(signedIn("ada"));
    expect(page).toMatchObject({
      kind: "deletion-pending",
      deletion: "pending",
      passkeys: { passkeys: [{ id: "ada" }] },
    });
    expect(page).not.toHaveProperty("assistants");
    expect(page).not.toHaveProperty("history");
    expect(host.dotyposRequests).toEqual([]);
  });
});

test("a failed section degrades alone", async () => {
  const host = await installedHost(1931, {
    released: ["login_passkeys"],
    listPasskeys: () => Promise.reject(new Error("synthetic outage")),
  });
  expect(await host.read(signedIn("ada"))).toMatchObject({
    kind: "linked",
    passkeys: { passkeys: null },
    assistants: [{ id: "ada" }],
    history: emptyHistory,
  });
});

test("a host without Dotypos keeps the session's settings", async () => {
  const host = await installedHost(1932, {
    dotypos: false,
    released: ["login_passkeys"],
  });
  expect(await host.read(signedIn("ada"))).toMatchObject({
    kind: "authenticated-unavailable",
    email: userOf("ada").email,
    passkeys: { passkeys: [{ id: "ada" }] },
    assistants: [{ id: "ada" }],
  });
});

test("concurrent callers of one host each read only their own session", async () => {
  const host = await installedHost(1941, { released: ["login_passkeys"] });
  const logins = ["ada", "grace", "alan"];
  // One shared context, as the RPC server runs its handlers.
  const pages = await Effect.runPromise(
    Effect.forEach(
      logins,
      (login) =>
        readAccountPage({}).pipe(
          Effect.provideService(Caller, signedIn(login))
        ),
      { concurrency: "unbounded" }
    ).pipe(Effect.provide(host.layer))
  );
  for (const [index, login] of logins.entries()) {
    expect(pages[index]).toMatchObject({
      email: userOf(login).email,
      passkeys: { accountId: `account-${login}`, passkeys: [{ id: login }] },
      assistants: [{ id: login }],
    });
  }
});

test("a caller never reads through a session another caller's request built", async () => {
  const host = await installedHost(1943, { released: ["login_passkeys"] });
  const page = await Effect.runPromise(
    readAccountPage({}).pipe(
      Effect.provideService(Caller, signedIn("ada")),
      Effect.provide(
        checkoutAccountAuthentication.pipe(
          Layer.provide(Layer.succeed(Caller, signedIn("grace"))),
          Layer.provideMerge(host.layer)
        )
      )
    )
  );
  expect(page).toMatchObject({
    kind: "linked",
    email: userOf("ada").email,
    passkeys: { accountId: "account-ada" },
  });
});

test("the account readers receive the session cookie and nothing else of the caller", async () => {
  const host = await installedHost(1942, { released: ["login_passkeys"] });
  await host.read(
    caller({
      cookie: `__Host-workspace-marketing-pending=1; ${sessionCookie("ada")}`,
      clientAddress: Option.some("192.0.2.1"),
      userAgent: Option.some("synthetic-agent"),
      analyticsConsent: { visitorId: "synthetic-visitor" },
    })
  );
  expect(host.readerHeaders).toEqual([
    [["cookie", sessionCookie("ada")]],
    [["cookie", sessionCookie("ada")]],
  ]);
});

test("each installed host decides its own releases", async () => {
  const [open, closed] = await Promise.all([
    installedHost(1951, { released: ["login_passkeys", "account_avatars"] }),
    installedHost(1952),
  ]);
  const [released, withheld] = await Promise.all([
    open.read(signedIn("ada")),
    closed.read(signedIn("ada")),
  ]);
  expect(released).toMatchObject({
    passkeys: { passkeys: [{ id: "ada" }] },
    avatar: { kind: "available" },
  });
  expect(withheld).toMatchObject({
    kind: "linked",
    avatar: { kind: "hidden" },
    referralsEnabled: false,
  });
  expect(withheld).not.toHaveProperty("passkeys");
});

// RpcTest skips serialization. Exercise the binary response too, including
// optional sections the loader suppresses for an unreleased feature.
const pageReply = () => {
  const page = AccountPageRpcs.requests.get("Account.page");
  if (!page) throw new Error("Missing account RPC");
  const { codecFor } = Effect.runSync(
    RpcSerialization.RpcSerialization.pipe(
      Effect.provide(WorkspaceRpcSerialization)
    )
  );
  return codecFor(page.successSchema);
};

const requestPage = (
  host: Awaited<ReturnType<typeof installedHost>>,
  who: typeof Caller.Service
) =>
  Effect.runPromise(
    RpcTest.makeClient(AccountPageRpcs).pipe(
      Effect.flatMap((client) => client["Account.page"]({})),
      Effect.map((reply) => {
        const codec = pageReply();
        return Schema.decodeUnknownSync(codec)(Schema.encodeSync(codec)(reply));
      }),
      Effect.result,
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          AccountPageRpcHandlers,
          CallerContextLive,
          layerCallerContextClient(who)
        ).pipe(Layer.provide(host.layer))
      )
    )
  );

test("the account page RPC serves each caller's own profile and forgets the preceding session", async () => {
  const host = await installedHost(1951, { released: ["login_passkeys"] });
  for (const login of ["ada", "grace"]) {
    expect(await requestPage(host, signedIn(login))).toMatchObject({
      _tag: "Success",
      success: {
        result: {
          kind: "linked",
          email: userOf(login).email,
          profile: { firstName: "Customer 1951" },
          passkeys: { accountId: `account-${login}` },
          history: emptyHistory,
        },
        invalidated: [],
      },
    });
    expect(await requestPage(host, caller())).toMatchObject({
      _tag: "Success",
      success: { result: { kind: "unauthenticated" }, invalidated: [] },
    });
  }
});

test("the installed account response includes released referral and avatar sections", async () => {
  const host = await installedHost(1954, {
    released: ["referrals", "account_avatars"],
  });
  expect(await requestPage(host, signedIn("ada"))).toMatchObject({
    _tag: "Success",
    success: {
      result: {
        kind: "linked",
        referralsEnabled: true,
        referrals: { summary: { code: referralCode } },
        avatar: { kind: "available" },
      },
    },
  });
});

test.each([
  ["ordinary host", { role: "ordinary" }],
  ["worker", { role: "tasks-worker" }],
  ["wrong PR settings", { runtimePr: 1953 }],
  ["missing customer provider", { dotypos: false }],
] as const)(
  "the account page RPC refuses %s before reading the customer's profile",
  async (_, options) => {
    let sessions = 0;
    const host = await installedHost(1952, {
      ...options,
      getSession: () => {
        sessions += 1;
        return Promise.reject(
          new Error("Unexpected session lookup on an unverified profile host")
        );
      },
    });
    expect(await requestPage(host, signedIn("ada"))).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "AccountAccessRefused", reason: "unavailable" },
    });
    expect(host.dotyposRequests).toEqual([]);
    expect(host.readerHeaders).toEqual([]);
    expect(sessions).toBe(0);
    expect(host.database.statements).toEqual([]);
  }
);
