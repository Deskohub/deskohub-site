import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  DotyposCloudIdSchema,
  type DotyposCustomer,
  DotyposCustomerIdSchema,
  DotyposUnavailable,
} from "@deskohub/dotypos";
import { DotyposServiceMock } from "@deskohub/dotypos/backend/service.mock";
import { testEmailAddress } from "@deskohub/test-email";
import { adminCustomersRpcHandlersOver } from "@deskohub/workspace-backend/features/administration/admin-customers-rpc-handlers";
import { AdministrationCustomerReads } from "@deskohub/workspace-backend/features/administration/administration-customer-reads.service";
import { withAmbientEnv } from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import {
  type AdministratorSessionOptions,
  recordAdministratorAccess,
} from "@deskohub/workspace-backend/shared/testing/administration-rpc.test-utils";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  AdminCustomersRpcs,
  Caller,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Logger, Option, Schema } from "effect";
import { Rpc, RpcGroup, RpcServer } from "effect/rpc";
import { mockAdministratorAccess } from "@/features/administrators/server/administrator-access.test-utils";
import { own, sibling } from "@/shared/rpc/preview-frontend-session.test-utils";
import { pageOutcome as readPage } from "@/shared/testing/page-outcome.test-utils";
import { captureWorkspaceLogs } from "@/shared/testing/workspace-telemetry.test-utils";
import {
  administrationHeaders,
  administrationPreviewFixtures,
  serveAdministrationApi,
} from "./installed-administration.test-utils";

const sessionCookie =
  "__Secure-better-auth.session_token=synthetic-installed-customers-session";
const customerId = DotyposCustomerIdSchema.make("customer-installed");
const absentCustomerId = DotyposCustomerIdSchema.make("customer-absent");
const localLabel = "Local Fallback";

const operator = {
  id: "synthetic-installed-customers-operator",
  email: testEmailAddress("installed-customers-operator"),
  emailVerified: true,
  name: "Synthetic Installed Operator",
  createdAt: new Date(0),
  updatedAt: new Date(0),
  deletionRequestedAt: null,
};

const dotyposCustomer = (lastName: string): DotyposCustomer => ({
  id: customerId,
  _cloudId: DotyposCloudIdSchema.make("cloud-synthetic"),
  firstName: "Preview",
  lastName,
  points: null,
  flags: "0",
  display: true,
  deleted: false,
});

const describedCustomer = (displayName: string) => ({
  id: customerId,
  displayName,
  hasName: true,
  lifecycle: "active" as const,
  email: null,
  phone: null,
});

const customerPage = (displayName: string) => ({
  dateFilterUnavailable: false,
  items: [
    {
      customer: describedCustomer(displayName),
      customerId,
      marketingConsent: "active" as const,
      reservationCount: 3,
      lastActivityAt: "2026-08-10T09:00:00Z",
    },
  ],
  page: 2,
  pageCount: 2,
  total: 26,
});

const customerActivity = {
  reservations: [],
  reservationHistoryTruncated: false,
  transactions: [],
  transactionHistoryTruncated: false,
  stats: {
    reservationCount: 3,
    favoriteProduct: null,
    favoriteReservationProduct: null,
    revenue: [],
    discountSavings: [],
  },
  marketingConsent: null,
};

const reservationActivity = {
  from: "2025-08-12",
  to: "2026-08-11",
  dates: [{ date: "2026-08-10", count: 2, category: "cowork-basic" as const }],
};

let routeLocale = "cs-CZ";
let connectionCalls = 0;
let localBuilds = 0;
const requestHeaders = administrationHeaders("/cs-CZ/admin/customers");
const localAccess = mockAdministratorAccess("installed-customers-local");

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
  locale: () => Promise.resolve(routeLocale),
}));

/** Counts each time the website builds a service of its own. */
const countingLocalBuilds = <A, E, R>(layer: Layer.Layer<A, E, R>) =>
  Layer.unwrap(
    Effect.sync(() => {
      localBuilds += 1;
      return layer;
    })
  );

const { AdministrationService } = await import("./administration.service");
AdministrationService.Live = countingLocalBuilds(
  Layer.mock(AdministrationService)({
    listCustomers: () => Effect.succeed(customerPage(localLabel)),
    loadCustomerActivity: () => Effect.succeed(customerActivity),
    loadCustomerReservationActivity: () => Effect.succeed(reservationActivity),
  })
);
const { AdministrationCustomerDirectory } = await import(
  "./customer-directory.service"
);
AdministrationCustomerDirectory.Live = countingLocalBuilds(
  AdministrationCustomerDirectory.Default.pipe(
    Layer.provide(
      DotyposServiceMock({
        searchCustomers: () => Effect.succeed([dotyposCustomer("Local")]),
        getCustomer: () => Effect.succeedSome(dotyposCustomer("Local")),
      })
    )
  )
);

const {
  loadAdministrationCustomer,
  loadAdministrationCustomerActivity,
  loadAdministrationCustomerBreadcrumbLabel,
  loadAdministrationCustomerReservationActivity,
  loadAdministrationCustomersPage,
} = await import("./page-data.server");
const { searchAdministrationCustomers } = await import("./actions");
const { m } = await import("./i18n");

const workspaceLogs = captureWorkspaceLogs();
const { disposables, openAdministrationPreview } =
  administrationPreviewFixtures();

interface CustomersApiOptions extends Partial<AdministratorSessionOptions> {
  readonly customerName?: string;
  /** Whether this preview's Dotypos and customer records fail. */
  readonly failing?: () => boolean;
}

interface RecordedCustomerRead {
  readonly read: string;
  readonly input: string | object;
  readonly locale: string | undefined;
}

const signedInOperator: AdministratorSessionOptions["getSession"] = async (
  headers
) => (headers.get("cookie") === sessionCookie ? { user: operator } : null);

/** The API's own customer handlers and guards over synthetic sources. */
const serveCustomersApi = (
  target: PreviewProofTarget,
  { customerName = "Installed", failing, ...session }: CustomersApiOptions
) => {
  const access = recordAdministratorAccess({
    getSession: signedInOperator,
    ...session,
  });
  const reads: RecordedCustomerRead[] = [];
  const answer = <A>(read: string, input: string | object, value: A) =>
    Effect.gen(function* () {
      const caller = yield* Effect.serviceOption(Caller);
      reads.push({
        read,
        input,
        locale: Option.getOrUndefined(caller)?.locale,
      });
      if (failing?.())
        return yield* new DotyposUnavailable({
          operation: "getCustomer",
          reason: "server",
        });
      return value;
    });

  const sources = Layer.merge(
    Layer.mock(AdministrationCustomerReads)({
      listCustomers: (input) =>
        answer("list", input, customerPage(`Preview ${customerName}`)).pipe(
          Effect.orDie
        ),
      loadCustomerActivity: (id) =>
        answer("activity", id, customerActivity).pipe(Effect.orDie),
      loadCustomerReservationActivity: (id) =>
        answer("reservation-activity", id, reservationActivity).pipe(
          Effect.orDie
        ),
    }),
    AdministrationCustomerDirectory.Default.pipe(
      Layer.provide(
        DotyposServiceMock({
          searchCustomers: (query) =>
            answer("search", query, [dotyposCustomer(customerName)]),
          getCustomer: (id) =>
            answer(
              "customer",
              id,
              id === customerId
                ? Option.some(dotyposCustomer(customerName))
                : Option.none()
            ),
        })
      )
    )
  );

  return {
    reads,
    grantLookups: access.grantLookups,
    forwardedCookies: access.forwardedCookies,
    actionLog: access.actionLog,
    answer: serveAdministrationApi(target, disposables, (path) =>
      RpcServer.layerHttp({
        group: AdminCustomersRpcs,
        path,
        protocol: "http",
        disableFatalDefects: true,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            adminCustomersRpcHandlersOver(sources),
            access.layer,
            WorkspaceRpcSerialization,
            Logger.layer([])
          )
        )
      )
    ),
  };
};

const openCustomersPreview = (
  target: PreviewProofTarget = own,
  options: CustomersApiOptions = {}
) => openAdministrationPreview(target, serveCustomersApi(target, options));

type Preview = Pick<
  Awaited<ReturnType<typeof openCustomersPreview>>,
  "origin" | "session"
>;

const { withPreviewFrontendSession } = await import(
  "@/shared/rpc/preview-frontend-request.server"
);

/** One request of an installed website whose own transport setting says local. */
const requestInstalled = <A>(
  preview: Preview,
  run: () => Promise<A>,
  {
    cookie = `${sessionCookie}; NEXT_LOCALE=en-US; untrusted=drop-me`,
    path = "/cs-CZ/admin/customers",
  }: { readonly cookie?: string | null; readonly path?: string } = {}
) =>
  withAmbientEnv({ WORKSPACE_ADMIN_TRANSPORT: "local" }, () =>
    withPreviewFrontendSession(
      preview.session,
      new Request(`${preview.origin}${path}`),
      () =>
        requestHeaders.run(
          new Headers({
            referer: `${preview.origin}${path}`,
            "x-deskohub-administration-path": path,
            ...(cookie !== null && { cookie }),
          }),
          run
        )
    )
  );

const outcomeOf = async <A>(load: () => Promise<A>) => {
  try {
    return await readPage(load);
  } catch (error) {
    return { kind: "error" as const, error };
  }
};

const loadList = (searchParams: Record<string, string> = {}) => {
  const page = loadAdministrationCustomersPage(Promise.resolve(searchParams));
  return Promise.all([page.input, page.result]);
};

/** Every page read of the customer area, each settled on its own. */
const pageReads = [
  () => loadList(),
  () => loadAdministrationCustomer(customerId),
  () => loadAdministrationCustomerBreadcrumbLabel(customerId, "cs-CZ"),
  () => loadAdministrationCustomerActivity(customerId),
  () => loadAdministrationCustomerReservationActivity(customerId),
];

const allPageOutcomes = async () => {
  const outcomes = [];
  for (const load of pageReads) outcomes.push(await outcomeOf<unknown>(load));
  return outcomes;
};

const searchRefused = {
  serverError: m.administrationCustomerSearchUnavailable(
    {},
    { locale: "cs-CZ" }
  ),
};

const expectNoLocalReads = () => {
  expect(localAccess.reads()).toBe(0);
  expect(localAccess.recordedActions()).toEqual([]);
  expect(localBuilds).toBe(0);
};

const unhandled: unknown[] = [];
const recordUnhandled: NodeJS.UnhandledRejectionListener = (reason) => {
  unhandled.push(reason);
};

beforeEach(() => {
  process.on("unhandledRejection", recordUnhandled);
  unhandled.length = 0;
  routeLocale = "cs-CZ";
  connectionCalls = 0;
  localBuilds = 0;
  localAccess.reset();
});

afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  process.off("unhandledRejection", recordUnhandled);
  expect(unhandled).toEqual([]);
  const logs = JSON.stringify(workspaceLogs.records());
  expect(logs).not.toContain(sessionCookie);
  expect(logs).not.toContain(operator.email);
  workspaceLogs.reset();
});

describe("installed administrator customer directory", () => {
  test("resolves the list's filters and rows from one protected read", async () => {
    const preview = await openCustomersPreview();

    const [input, result] = await requestInstalled(preview, () =>
      loadList({ page: "2", sort: "reservations", marketingConsent: "granted" })
    );

    const criteria = {
      direction: "desc",
      marketingConsent: "active",
      page: 2,
      sort: "reservations",
    };
    expect(input).toEqual(expect.objectContaining(criteria));
    expect(result).toEqual(customerPage("Preview Installed"));
    expect(preview.api.reads).toEqual([
      { read: "list", input: criteria, locale: "cs-CZ" },
    ]);
    expect(connectionCalls).toBe(1);
    expectNoLocalReads();
  });

  test("reads a customer, its breadcrumb and both activities as the signed-in operator", async () => {
    const preview = await openCustomersPreview();

    const loaded = await requestInstalled(preview, () =>
      Promise.all([
        loadAdministrationCustomer(customerId),
        loadAdministrationCustomerBreadcrumbLabel(customerId, "cs-CZ"),
        loadAdministrationCustomerActivity(customerId),
        loadAdministrationCustomerReservationActivity(customerId),
      ])
    );

    expect(loaded).toEqual([
      {
        kind: "found",
        customer: {
          ...describedCustomer("Preview Installed"),
          discountGroupId: null,
        },
      },
      "Preview Installed",
      customerActivity,
      reservationActivity,
    ]);
    expect(new Set(preview.api.reads.map(({ locale }) => locale))).toEqual(
      new Set(["cs-CZ"])
    );
    // The API authenticates each read from the session cookie alone.
    expect(new Set(preview.api.forwardedCookies)).toEqual(
      new Set([sessionCookie])
    );
    expect(preview.api.grantLookups).toHaveLength(preview.api.reads.length);
    for (const lookup of preview.api.grantLookups)
      expect(lookup).toMatchObject({
        accountId: operator.id,
        role: "administrator",
      });
    expect(preview.api.actionLog.actions()).toEqual([]);
    expectNoLocalReads();
  });

  test("reads a customer the preview's Dotypos doesn't know as absent", async () => {
    const preview = await openCustomersPreview();

    expect(
      await requestInstalled(preview, async () => [
        await loadAdministrationCustomer(absentCustomerId),
        await loadAdministrationCustomerBreadcrumbLabel(
          absentCustomerId,
          "cs-CZ"
        ),
      ])
    ).toEqual([{ kind: "absent" }, undefined]);
    expectNoLocalReads();
  });

  test("searches the preview's customers in the action's locale without recording a change", async () => {
    const preview = await openCustomersPreview();

    expect(
      await requestInstalled(preview, () =>
        searchAdministrationCustomers({ query: "  preview  " })
      )
    ).toEqual({
      data: {
        kind: "matched",
        customers: [describedCustomer("Preview Installed")],
      },
    });
    expect(preview.api.reads).toEqual([
      { read: "search", input: "preview", locale: "cs-CZ" },
    ]);
    expect(preview.api.actionLog.actions()).toEqual([]);

    const invalid = await requestInstalled(preview, () =>
      searchAdministrationCustomers({ query: "" })
    );
    expect(invalid).toHaveProperty("validationErrors");
    expect(preview.api.reads).toHaveLength(1);
    expectNoLocalReads();
  });

  test("sends signed-out callers to sign-in and refuses their search", async () => {
    const preview = await openCustomersPreview();
    const signedOut = { cookie: null, path: "/cs-CZ/admin/customers?page=2" };

    for (const outcome of await requestInstalled(
      preview,
      allPageOutcomes,
      signedOut
    ))
      expect(outcome).toEqual({
        kind: "redirect",
        location: `/cs-CZ/auth/sign-in?returnTo=${encodeURIComponent(signedOut.path)}`,
      });
    expect(
      await requestInstalled(
        preview,
        () => searchAdministrationCustomers({ query: "preview" }),
        signedOut
      )
    ).toEqual(searchRefused);

    expect(preview.api.reads).toEqual([]);
    expectNoLocalReads();
  });

  test("rejects both list projections when only one is awaited", async () => {
    const preview = await openCustomersPreview();
    const awaitOnly = (projection: "input" | "result") =>
      requestInstalled(
        preview,
        () =>
          outcomeOf<unknown>(
            () =>
              loadAdministrationCustomersPage(Promise.resolve({}))[projection]
          ),
        { cookie: null }
      );

    expect(await awaitOnly("input")).toMatchObject({ kind: "redirect" });
    expect(await awaitOnly("result")).toMatchObject({ kind: "redirect" });
    // The hook also checks the sibling left no unhandled rejection.
    expectNoLocalReads();
  });

  test("stops an operator whose grant, account or standing is gone at the next read", async () => {
    let granted = true;
    let review = false;
    let deletionRequestedAt: Date | null = null;
    const preview = await openCustomersPreview(own, {
      getSession: async () => ({ user: { ...operator, deletionRequestedAt } }),
      hasGrant: () => Effect.sync(() => granted),
      isReviewAccount: () => Effect.sync(() => review),
    });
    const expectRefused = async () => {
      preview.api.reads.length = 0;
      for (const outcome of await requestInstalled(preview, allPageOutcomes))
        expect(outcome).toEqual({ kind: "not-found" });
      expect(
        await requestInstalled(preview, () =>
          searchAdministrationCustomers({ query: "preview" })
        )
      ).toEqual(searchRefused);
      expect(preview.api.reads).toEqual([]);
    };

    expect(
      await requestInstalled(preview, () =>
        loadAdministrationCustomer(customerId)
      )
    ).toMatchObject({ kind: "found" });

    granted = false;
    await expectRefused();
    granted = true;
    review = true;
    await expectRefused();
    review = false;
    deletionRequestedAt = new Date();
    await expectRefused();
    expectNoLocalReads();
  });

  test("shows an unavailable customer only when the API answers that its records failed", async () => {
    const preview = await openCustomersPreview(own, { failing: () => true });

    const [list, lookup, breadcrumb, activity, reservations] =
      await requestInstalled(preview, allPageOutcomes);
    const unavailable = {
      kind: "error",
      error: { _tag: "AdminCustomersUnavailable" },
    };
    expect(lookup).toEqual({ kind: "ok", value: { kind: "unavailable" } });
    expect(breadcrumb).toEqual({ kind: "ok", value: undefined });
    expect(list).toMatchObject(unavailable);
    expect(activity).toMatchObject(unavailable);
    expect(reservations).toMatchObject(unavailable);
    expect(
      await requestInstalled(preview, () =>
        searchAdministrationCustomers({ query: "preview" })
      )
    ).toEqual(searchRefused);
    expectNoLocalReads();
  });

  test("shows no customer page when the API can't confirm the caller", async () => {
    const preview = await openCustomersPreview(own, {
      getSession: () => Promise.reject(new Error("session store unavailable")),
    });

    for (const outcome of await requestInstalled(preview, allPageOutcomes))
      expect(outcome).toMatchObject({
        kind: "error",
        error: { _tag: "CallerAuthenticationUnavailable" },
      });
    expect(
      await requestInstalled(preview, () =>
        searchAdministrationCustomers({ query: "preview" })
      )
    ).toEqual(searchRefused);
    expect(preview.api.reads).toEqual([]);
    expectNoLocalReads();
  });

  test("never falls back when the paired API has no customer operations or is unreachable", async () => {
    const partialRpcs = RpcGroup.make(
      Rpc.make("AdminCustomers.notServed", { success: Schema.Void })
    );
    const partial = await openAdministrationPreview(own, {
      answer: serveAdministrationApi(own, disposables, (path) =>
        RpcServer.layerHttp({
          group: partialRpcs,
          path,
          protocol: "http",
          disableFatalDefects: true,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              partialRpcs.toLayer({
                "AdminCustomers.notServed": () => Effect.void,
              }),
              WorkspaceRpcSerialization,
              Logger.layer([])
            )
          )
        )
      ),
    });
    const missing = await openAdministrationPreview(own, {
      answer: async () => new Response(null, { status: 503 }),
    });

    for (const preview of [partial, missing]) {
      for (const outcome of await requestInstalled(preview, allPageOutcomes))
        expect(outcome).toMatchObject({
          kind: "error",
          error: { _tag: "PreviewBackendUnavailable" },
        });
      expect(
        await requestInstalled(preview, () =>
          searchAdministrationCustomers({ query: "preview" })
        )
      ).toEqual(searchRefused);
    }
    expectNoLocalReads();
  });

  test("refuses reads after the installation or its request has closed", async () => {
    const preview = await openCustomersPreview();
    const release = Promise.withResolvers<void>();
    let late: ReturnType<typeof allPageOutcomes> | undefined;
    let lateSearch:
      | ReturnType<typeof searchAdministrationCustomers>
      | undefined;
    const refused = {
      kind: "error",
      error: { _tag: "PreviewBackendUnavailable", reason: "authorization" },
    };

    await requestInstalled(preview, async () => {
      late = release.promise.then(allPageOutcomes);
      lateSearch = release.promise.then(() =>
        searchAdministrationCustomers({ query: "preview" })
      );
    });
    release.resolve();
    for (const outcome of (await late) ?? [])
      expect(outcome).toMatchObject(refused);
    expect(await lateSearch).toEqual(searchRefused);

    await requestInstalled(preview, async () => {
      await preview.close();
      for (const outcome of await allPageOutcomes())
        expect(outcome).toMatchObject(refused);
      expect(await searchAdministrationCustomers({ query: "preview" })).toEqual(
        searchRefused
      );
    });
    expect(preview.api.reads).toEqual([]);
    expectNoLocalReads();
  });

  test("keeps the same customer ID and operator apart on two installed previews", async () => {
    let siblingGranted = true;
    const ownPreview = await openCustomersPreview(own);
    const siblingPreview = await openCustomersPreview(sibling, {
      customerName: "Sibling",
      hasGrant: () => Effect.sync(() => siblingGranted),
    });
    const label = () =>
      loadAdministrationCustomerBreadcrumbLabel(customerId, "cs-CZ");

    expect(
      await Promise.all([
        requestInstalled(ownPreview, label),
        requestInstalled(siblingPreview, label),
      ])
    ).toEqual(["Preview Installed", "Preview Sibling"]);

    siblingGranted = false;
    expect(
      await Promise.all([
        requestInstalled(ownPreview, () => outcomeOf(label)),
        requestInstalled(siblingPreview, () => outcomeOf(label)),
      ])
    ).toEqual([
      { kind: "ok", value: "Preview Installed" },
      { kind: "not-found" },
    ]);
    expectNoLocalReads();
  });
});

describe("customer directory outside an installed preview", () => {
  const requestOrdinary = <A>(run: () => Promise<A>) =>
    withAmbientEnv({ WORKSPACE_ADMIN_TRANSPORT: "local" }, () =>
      requestHeaders.run(
        new Headers({
          referer: "https://deskohub.test/cs-CZ/admin/customers",
          "x-deskohub-administration-path": "/cs-CZ/admin/customers",
        }),
        run
      )
    );

  test("reads the website's own services behind its own guards", async () => {
    const [list, lookup, breadcrumb, activity, reservations] =
      await requestOrdinary(allPageOutcomes);

    expect(list).toMatchObject({
      kind: "ok",
      value: [{ page: 1, sort: "activity" }, customerPage(localLabel)],
    });
    expect(lookup).toMatchObject({ kind: "ok", value: { kind: "found" } });
    expect(breadcrumb).toEqual({ kind: "ok", value: "Preview Local" });
    expect(activity).toEqual({ kind: "ok", value: customerActivity });
    expect(reservations).toEqual({ kind: "ok", value: reservationActivity });
    expect(
      await requestOrdinary(() =>
        searchAdministrationCustomers({ query: "preview" })
      )
    ).toMatchObject({ data: { kind: "matched" } });

    localBuilds = 0;
    localAccess.set("not-administrator");
    for (const outcome of await requestOrdinary(allPageOutcomes))
      expect(outcome).toEqual({ kind: "not-found" });
    expect(
      await requestOrdinary(() =>
        searchAdministrationCustomers({ query: "preview" })
      )
    ).toEqual(searchRefused);
    expect(localBuilds).toBe(0);
  });
});
