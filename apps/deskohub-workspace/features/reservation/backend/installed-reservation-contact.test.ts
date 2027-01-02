import { StandaloneBackendHost } from "@deskohub/workspace-backend/standalone-backend-host";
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
import {
  DotyposCustomerIdSchema,
  DotyposCustomerSchema,
  DotyposReservationSchema,
  DotyposService,
} from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { testEmailAddress } from "@deskohub/test-email";
import {
  AccountPageRpcHandlers,
  CallerContextLive,
} from "@deskohub/workspace-backend";
import { makeRecordingAdvisoryLock } from "@deskohub/workspace-backend/db/postgres-advisory-lock.test-utils";
import { makeRecordingWorkspaceDatabase } from "@deskohub/workspace-backend/db/recording-database.test-utils";
import { ContainerAccountReaders } from "@deskohub/workspace-backend/features/account/auth/container-auth";
import { WorkspaceSessionAuthority } from "@deskohub/workspace-backend/features/account/auth/rpc-session";
import { ReviewAccounts } from "@deskohub/workspace-backend/features/review-accounts/backend/review-accounts.repository";
import { getReviewAccountContact } from "@deskohub/workspace-backend/features/review-accounts/review-account-contact";
import { previewExternalProviders } from "@deskohub/workspace-backend/shared/preview-external-providers";
import { makePreviewHarness } from "@deskohub/workspace-backend/shared/preview-external-providers.test-utils";
import { installedPreviewStatement } from "@deskohub/workspace-backend/shared/preview-host-markers.test-utils";
import { workspaceHost } from "@deskohub/workspace-backend/shared/workspace-host";
import { previewApiRoutes } from "@deskohub/workspace-cloud-run/preview-api-routes";
import { previewRpcPath } from "@deskohub/workspace-cloud-run/preview-generation";
import {
  AccountPageRpcs,
  RequireCustomerApiHost,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import {
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc/cache-tags";
import { ConfigProvider, Effect, Layer, Redacted, Schema } from "effect";
import { HttpRouter } from "effect/http";
import { RpcServer } from "effect/rpc";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import { CustomerAccountContactService } from "@/features/account/backend/customer-account-contact.service";
import { MarketingConsentLedger } from "@/features/legal/backend/marketing-consent-ledger";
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
import {
  apiEnv,
  bindingFor,
  previewCallerLayer,
} from "@/shared/rpc/preview-frontend-startup.test-utils";
import { CustomerLastReservationService } from "./customer-last-reservation.service";

const nextHeaders = { ...(await import("next/headers")) };
const nextServer = { ...(await import("next/server")) };
const nextCache = { ...(await import("next/cache")) };

let requestHeaders = new Headers();
const afterResponse: (() => Promise<void>)[] = [];
const revalidated: string[] = [];
mock.module("next/headers", () => ({
  ...nextHeaders,
  headers: async () => requestHeaders,
}));
mock.module("next/server", () => ({
  ...nextServer,
  after: (work: () => Promise<void>) => {
    afterResponse.push(work);
  },
}));
mock.module("next/cache", () => ({
  ...nextCache,
  revalidateTag: (tag: string) => {
    revalidated.push(tag);
  },
}));

const { loadReservationCheckoutAccount } = await import(
  "./reservation-existing-customer.server"
);

// The website's own account services. An installed page must build none.
const ordinaryServices = [
  CurrentCustomerAccount.Live,
  CustomerAccountContactService.Live,
  CustomerLastReservationService.Live,
  MarketingConsentLedger.Live,
] as const;
let ordinaryBuilds = 0;
const counted = <I, E, R>(layer: Layer.Layer<I, E, R>) =>
  Layer.unwrap(
    Effect.sync(() => {
      ordinaryBuilds += 1;
      return layer;
    })
  );
CurrentCustomerAccount.Live = counted(
  Layer.mock(CurrentCustomerAccount, {
    peek: Effect.succeed({ kind: "signed-out" } as const),
  })
);
CustomerAccountContactService.Live = counted(
  Layer.mock(CustomerAccountContactService, {})
);
CustomerLastReservationService.Live = counted(
  Layer.mock(CustomerLastReservationService, {})
);
MarketingConsentLedger.Live = counted(Layer.mock(MarketingConsentLedger, {}));

const kinds = ["cowork", "meeting-room", "office", "table"] as const;

const storedDetails = {
  cowork: {
    kind: "cowork",
    entryTier: "reserved-desk",
    coffee: true,
    monitorOption: "2x27-4k",
  },
  "meeting-room": { kind: "meeting-room" },
  office: { kind: "office" },
  table: { kind: "table" },
} as const;

const bookedSpans = {
  "meeting-room": ["2026-07-01T08:00:00.000Z", "2026-07-01T12:00:00.000Z", "1"],
  office: ["2026-06-30T22:00:00.000Z", "2026-07-03T22:00:00.000Z", "4"],
  table: ["2026-07-01T08:00:00.000Z", "2026-07-01T12:00:00.000Z", "5"],
} as const;

const lastReservations = {
  cowork: storedDetails.cowork,
  "meeting-room": { kind: "meeting-room", duration: "hour:4" },
  office: { kind: "office", dayCount: 3, seats: 4 },
  table: { kind: "table", seats: 5 },
} as const;

const customerIds = { ada: "60111", grace: "60222" } as const;
type Login = keyof typeof customerIds;
const logins = ["ada", "grace"] as const;
const createdAt = new Date("2026-01-01T00:00:00Z");

const emailOf = (login: Login) => testEmailAddress(`reservation-${login}`);
const signIn = (login: Login) => {
  requestHeaders = new Headers({
    cookie: `ordinary=1; __Secure-better-auth.session_token=${login}`,
  });
};
const loginOf = (headers: Headers) =>
  logins.find((login) =>
    headers.get("cookie")?.endsWith(`session_token=${login}`)
  );

type HostOptions = {
  readonly deletionRequested?: boolean;
  readonly emailVerified?: boolean;
  readonly review?: boolean;
  readonly unlinked?: boolean;
  readonly ambiguousEmail?: boolean;
  readonly sessionEnded?: boolean;
  readonly sessionFails?: boolean;
  readonly withoutProfileName?: boolean;
  readonly consentCrashes?: boolean;
  readonly unverifiedHost?: boolean;
};

/** The account services of an installed API over its own synthetic data. */
const accountHost = async (options: HostOptions) => {
  const database = await makeRecordingWorkspaceDatabase((sql, params) => {
    const from = sql.slice(sql.indexOf(" from "));
    if (from.startsWith(' from "customer_accounts"')) {
      if (from.includes('"review"')) return options.review ? [["review"]] : [];
      const login = logins.find((name) => params.includes(`account-${name}`));
      return login &&
        !options.unlinked &&
        sql.slice(0, sql.indexOf(" from ")).includes('"dotypos_customer_id"')
        ? [[customerIds[login]]]
        : [];
    }
    if (from.startsWith(' from "auth"."user"')) {
      const login = logins.find((name) => params.includes(`account-${name}`));
      return login ? [[emailOf(login), null]] : [];
    }
    if (from.startsWith(' from "customer_marketing_consents"')) {
      if (options.consentCrashes) throw new Error("Synthetic crash");
      return params.includes(customerIds.ada) ? [["active"]] : [];
    }
    if (from.startsWith(' from "workspace_reservations"')) {
      const kind = kinds.find((name) => params.includes(name));
      return kind && params.includes(customerIds.ada)
        ? [[`booked-${kind}`, storedDetails[kind]]]
        : [];
    }
    return [];
  });
  const customerFor = (login: Login) =>
    Schema.decodeUnknownSync(DotyposCustomerSchema)({
      id: DotyposCustomerIdSchema.make(customerIds[login]),
      _cloudId: "synthetic-cloud",
      firstName: options.withoutProfileName ? "" : `Synthetic ${login}`,
      points: "0",
      flags: "0",
      display: true,
      deleted: false,
    });
  const customers = [customerFor(logins[0]), customerFor(logins[1])] as const;
  const { service } = makeInMemoryDotypos({
    customers,
    reservations: (["meeting-room", "office", "table"] as const).map((kind) => {
      const [startDate, endDate, seats] = bookedSpans[kind];
      return Schema.decodeUnknownSync(DotyposReservationSchema)({
        id: `booked-${kind}`,
        _branchId: "branch",
        _cloudId: "synthetic-cloud",
        _customerId: customerIds.ada,
        startDate,
        endDate,
        seats,
        status: "CONFIRMED",
      });
    }),
  });
  let sessionReads = 0;
  const { calendar, calendarResources } = makePreviewHarness("reservation");
  const services = Layer.mergeAll(
    database.layer,
    makeRecordingAdvisoryLock().layer,
    ReviewAccounts.Default.pipe(Layer.provide(database.layer)),
    Layer.succeed(ContainerAccountReaders, null),
    Layer.succeed(WorkspaceSessionAuthority, {
      getSession: async ({ headers }) => {
        sessionReads += 1;
        if (options.sessionFails) throw new Error("Synthetic session outage");
        const login = loginOf(headers);
        if (options.sessionEnded || !login) return null;
        return {
          user: {
            id: `account-${login}`,
            email: emailOf(login),
            emailVerified: options.emailVerified ?? true,
            name: "",
            createdAt,
            updatedAt: createdAt,
            deletionRequestedAt: options.deletionRequested ? createdAt : null,
          },
        };
      },
    }),
    options.unverifiedHost
      ? workspaceHost("unproven")
      : Layer.merge(
          installedPreviewStatement(bindingFor(own)),
          previewExternalProviders({
            binding: bindingFor(own),
            role: "api",
            calendar,
            calendarResources,
            dotypos: Layer.succeed(DotyposService, {
              ...service,
              findCustomer: () =>
                options.ambiguousEmail
                  ? Effect.succeed({
                      _tag: "Ambiguous",
                      matches: customers,
                    } as const)
                  : Effect.succeed({ _tag: "NotFound", matches: [] } as const),
            }),
          })
        ),
    ConfigProvider.layer(
      ConfigProvider.fromEnvRecord({
        ...apiEnv(own),
        DATABASE_URL: syntheticDatabaseUrl,
      })
    )
  );
  return {
    database,
    sessionReads: () => sessionReads,
    handlers: Layer.merge(AccountPageRpcHandlers, CallerContextLive).pipe(
      Layer.provide(StandaloneBackendHost),
      Layer.provide(services)
    ),
  };
};

type AccountHandlers = Awaited<ReturnType<typeof accountHost>>["handlers"];

const disposables: (() => Promise<void>)[] = [];

/** An installed website whose paired API serves `handlers`. */
const openPreview = async (
  handlers: AccountHandlers,
  respond?: () => Response
) => {
  const world = frontendWorld(own);
  const api = HttpRouter.toWebHandler(
    previewApiRoutes(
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
        }).pipe(Layer.provide(Layer.merge(handlers, WorkspaceRpcSerialization)))
    ),
    { disableLogger: true }
  );
  let calls = 0;
  world.provider.answer = async (request: Request) => {
    if (new URL(request.url).pathname !== previewRpcPath) {
      return world.api.api.handler(request);
    }
    calls += 1;
    return respond ? respond() : api.handler(request);
  };
  const { session, close } = await openScopedSession(world);
  disposables.push(async () => {
    await close();
    await api.dispose();
    await world.dispose();
  });

  return {
    close,
    calls: () => calls,
    envelopes: world.envelopes,
    run: async <A>(work: () => Promise<A>) => {
      const pending = runWithPreviewFrontendRequest(
        session,
        new Request(`${originOf(own)}/en-US/reservation/cowork`),
        work
      );
      if (!pending) throw new Error("Expected an installed request scope");
      return await pending;
    },
  };
};

/** The paired API answering one fixed checkout account. */
const answering = (
  answer: () => {
    readonly status: "linked";
    readonly customer: {
      readonly contact: {
        readonly name: string;
        readonly email: string;
        readonly phone: null;
      };
      readonly hasMarketingConsent: boolean;
      readonly lastReservation: { readonly kind: "table"; seats: number };
    };
  }
): AccountHandlers =>
  Layer.mergeAll(
    previewCallerLayer,
    Layer.succeed(RequireCustomerApiHost, (call) => call),
    AccountPageRpcs.toLayer({
      "Account.page": () => Effect.die("Unexpected account page read"),
      "Account.agentSession": () => Effect.die("Unexpected session read"),
      "Account.agentConsent": () => Effect.die("Unexpected consent read"),
      "Account.storedProfile": () => Effect.die("Unexpected profile read"),
      "Account.reservationCheckout": () =>
        Effect.succeed({
          result: answer(),
          invalidated: [workspaceCacheTag(workspaceCacheTags.reservations)],
        }),
    })
  );

beforeEach(() => {
  signIn("ada");
  ordinaryBuilds = 0;
  afterResponse.length = 0;
  revalidated.length = 0;
});

afterEach(async () => {
  await Promise.all(disposables.splice(0).map((dispose) => dispose()));
});

afterAll(() => {
  [
    CurrentCustomerAccount.Live,
    CustomerAccountContactService.Live,
    CustomerLastReservationService.Live,
    MarketingConsentLedger.Live,
  ] = ordinaryServices;
  mock.module("next/headers", () => nextHeaders);
  mock.module("next/server", () => nextServer);
  mock.module("next/cache", () => nextCache);
});

const linkedAs = (login: Login) => ({
  name: `Synthetic ${login}`,
  email: emailOf(login),
  phone: null,
});

describe("an installed reservation page", () => {
  test.each(kinds)(
    "reads the %s form's account, consent and last booking from its paired API",
    async (kind) => {
      const host = await accountHost({});
      const preview = await openPreview(host.handlers);

      expect(
        await preview.run(() => loadReservationCheckoutAccount(kind))
      ).toEqual({
        status: "linked",
        customer: {
          contact: linkedAs("ada"),
          hasMarketingConsent: true,
          lastReservation: lastReservations[kind],
        },
      });
      expect(preview.calls()).toBe(1);
      expect(
        preview.envelopes.every(({ privateRequest }) => privateRequest)
      ).toBe(true);
      expect(ordinaryBuilds).toBe(0);
    }
  );

  test("reads each session's own customer and nobody else's", async () => {
    const host = await accountHost({});
    const preview = await openPreview(host.handlers);

    await preview.run(() => loadReservationCheckoutAccount("cowork"));
    signIn("grace");
    expect(
      await preview.run(() => loadReservationCheckoutAccount("cowork"))
    ).toEqual({
      status: "linked",
      customer: { contact: linkedAs("grace"), hasMarketingConsent: false },
    });
    requestHeaders = new Headers();
    expect(
      await preview.run(() => loadReservationCheckoutAccount("cowork"))
    ).toEqual({ status: "signed-out" });
    // The guest needs no backend call.
    expect(preview.calls()).toBe(2);
    expect(ordinaryBuilds).toBe(0);
  });

  test.each<
    [string, HostOptions, { readonly status: "unavailable" | "signed-out" }]
  >([
    ["an ended session", { sessionEnded: true }, { status: "signed-out" }],
    [
      "an account awaiting deletion",
      { deletionRequested: true },
      { status: "signed-out" },
    ],
    [
      "an unverified email",
      { emailVerified: false },
      { status: "unavailable" },
    ],
    [
      "an unreadable session",
      { sessionFails: true },
      { status: "unavailable" },
    ],
    [
      "an API that isn't a verified preview",
      { unverifiedHost: true },
      { status: "unavailable" },
    ],
  ])(
    "answers %s without reading a customer",
    async (_label, options, expected) => {
      const host = await accountHost(options);
      const preview = await openPreview(host.handlers);

      expect(
        await preview.run(() => loadReservationCheckoutAccount("office"))
      ).toEqual(expected);
      expect(
        host.database.statements.filter(({ sql }) =>
          /from "(workspace_reservations|customer_marketing_consents)"/.test(
            sql
          )
        )
      ).toEqual([]);
      expect(ordinaryBuilds).toBe(0);
    }
  );

  test("books a review account with its synthetic contact", async () => {
    const host = await accountHost({ review: true });
    const preview = await openPreview(host.handlers);

    expect(
      await preview.run(() => loadReservationCheckoutAccount("cowork"))
    ).toEqual({
      status: "review-account",
      contact: getReviewAccountContact(emailOf("ada")),
    });
  });

  test("resolves an unlinked account under its rechecked session before asking for a profile", async () => {
    const linked = await accountHost({});
    const linkedPreview = await openPreview(linked.handlers);
    await linkedPreview.run(() => loadReservationCheckoutAccount("cowork"));

    const host = await accountHost({ unlinked: true });
    const preview = await openPreview(host.handlers);
    expect(
      await preview.run(() => loadReservationCheckoutAccount("cowork"))
    ).toEqual({ status: "profile-missing", email: emailOf("ada") });
    // Resolving reads the session again; a linked account never resolves.
    expect(host.sessionReads()).toBeGreaterThan(linked.sessionReads());
    expect(ordinaryBuilds).toBe(0);
  });

  test("sends an account with several exact-email customers to support", async () => {
    const host = await accountHost({ unlinked: true, ambiguousEmail: true });
    const preview = await openPreview(host.handlers);

    expect(
      await preview.run(() => loadReservationCheckoutAccount("table"))
    ).toEqual({ status: "support-required" });
    expect(ordinaryBuilds).toBe(0);
  });

  test("asks a linked account whose saved name can't book for its profile", async () => {
    const host = await accountHost({ withoutProfileName: true });
    const preview = await openPreview(host.handlers);

    expect(
      await preview.run(() => loadReservationCheckoutAccount("cowork"))
    ).toEqual({ status: "profile-missing", email: emailOf("ada") });
  });

  test("offers a retry when the account read crashes in the API", async () => {
    const host = await accountHost({ consentCrashes: true });
    const preview = await openPreview(host.handlers);

    expect(
      await preview.run(() => loadReservationCheckoutAccount("cowork"))
    ).toEqual({ status: "unavailable" });
    expect(ordinaryBuilds).toBe(0);
  });

  test("marks the tags the API made stale after the response", async () => {
    const preview = await openPreview(
      answering(() => ({
        status: "linked",
        customer: {
          contact: linkedAs("ada"),
          hasMarketingConsent: false,
          lastReservation: { kind: "table", seats: 2 },
        },
      }))
    );

    // Options of another family never seed this form.
    expect(
      await preview.run(() => loadReservationCheckoutAccount("office"))
    ).toEqual({
      status: "linked",
      customer: { contact: linkedAs("ada"), hasMarketingConsent: false },
    });
    expect(revalidated).toEqual([]);
    for (const work of afterResponse) await work();
    expect(revalidated).toEqual([workspaceCacheTags.reservations]);
  });

  test.each([
    ["down", () => new Response(null, { status: 503 })],
    [
      "malformed",
      () =>
        new Response("not-an-rpc-answer", {
          headers: { "content-type": "application/json" },
        }),
    ],
  ])(
    "offers a retry without the ordinary website when its API is %s",
    async (_label, respond) => {
      const host = await accountHost({});
      const preview = await openPreview(host.handlers, respond);

      expect(
        await preview.run(() => loadReservationCheckoutAccount("cowork"))
      ).toEqual({ status: "unavailable" });
      expect(ordinaryBuilds).toBe(0);
    }
  );

  test.each(["cowork", "table"] as const)(
    "refuses a stale %s request even without a session cookie",
    async (kind) => {
      const host = await accountHost({});
      const preview = await openPreview(host.handlers);
      const resume = Promise.withResolvers<void>();
      let late: Promise<unknown> | undefined;
      requestHeaders = new Headers();
      await preview.run(async () => {
        late = resume.promise.then(() => loadReservationCheckoutAccount(kind));
      });
      await preview.close();
      resume.resolve();

      expect(await late).toEqual({ status: "unavailable" });
      expect(preview.calls()).toBe(0);
      expect(ordinaryBuilds).toBe(0);
    }
  );
});

test("the ordinary website reads its own account services", async () => {
  expect(await loadReservationCheckoutAccount("cowork")).toEqual({
    status: "signed-out",
  });
  expect(ordinaryBuilds).toBe(4);
});
