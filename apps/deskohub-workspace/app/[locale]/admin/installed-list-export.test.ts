import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  test,
} from "bun:test";
import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { adminCustomersRpcHandlersOver } from "@deskohub/workspace-backend/features/administration/admin-customers-rpc-handlers";
import { adminReservationsRpcHandlersOver } from "@deskohub/workspace-backend/features/administration/admin-reservations-rpc-handlers";
import { AdministrationCustomerReads } from "@deskohub/workspace-backend/features/administration/administration-customer-reads.service";
import { AdministrationReservationReads } from "@deskohub/workspace-backend/features/administration/administration-reservation-reads.service";
import { AdministrationCustomerDirectory } from "@deskohub/workspace-backend/features/administration/customer-directory.service";
import { ReservationAccessAdministration } from "@deskohub/workspace-backend/features/administration/reservation-access-administration.service";
import { ReservationAdministrationService } from "@deskohub/workspace-backend/features/administration/reservation-administration.service";
import { WithdrawalService } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal.service";
import { withAmbientEnv } from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import {
  type AdministratorSessionOptions,
  recordAdministratorAccess,
} from "@deskohub/workspace-backend/shared/testing/administration-rpc.test-utils";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  AdminCustomersRpcs,
  AdminReservationsRpcs,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Cause, Effect, Layer, Logger } from "effect";
import { RpcServer } from "effect/rpc";
import type {
  AdministrationCustomerExportInput,
  AdministrationCustomerSummary,
  AdministrationReservationExportInput,
  AdministrationReservationSummary,
} from "@/features/administration/administration.service";
import {
  administrationPreviewFixtures,
  serveAdministrationApi,
} from "@/features/administration/installed-administration.test-utils";
import { servePartialExportsApi } from "@/features/administration/installed-list-export.test-utils";
import { AdministrationListSourceUnavailableError } from "@/features/administration/provider-read-policy";
import { mockAdministratorAccess } from "@/features/administrators/server/administrator-access.test-utils";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { withPreviewFrontendSession } from "@/shared/rpc/preview-frontend-request.server";
import { makeGate } from "@/shared/rpc/preview-frontend-request.test-utils";
import { own, sibling } from "@/shared/rpc/preview-frontend-session.test-utils";
import { captureWorkspaceLogs } from "@/shared/testing/workspace-telemetry.test-utils";

const syntheticSessionCookie =
  "__Secure-better-auth.session_token=synthetic-installed-export-session";
const syntheticNoisyCookies = `${syntheticSessionCookie}; NEXT_LOCALE=cs-CZ; ph_synthetic_posthog=synthetic`;

const syntheticAdministratorUser = {
  id: "synthetic-installed-export-account",
  email: testEmailAddress("installed-list-export-admin"),
  emailVerified: true,
  name: "Synthetic Export Administrator",
  createdAt: new Date(0),
  updatedAt: new Date(0),
  deletionRequestedAt: null,
};

/** The one session both hosts know, unless a test changes its account. */
const syntheticSession =
  (user: Partial<{ emailVerified: boolean; deletionRequestedAt: Date }> = {}) =>
  async (headers: Headers) =>
    headers.get("cookie") === syntheticSessionCookie
      ? { user: { ...syntheticAdministratorUser, ...user } }
      : null;

/** A customer and their reservation, whose name marks the host they are on. */
const exportRows = (
  name: string
): {
  readonly customer: AdministrationCustomerSummary;
  readonly reservation: AdministrationReservationSummary;
} => {
  const id = DotyposCustomerIdSchema.make("synthetic-export-customer");
  const customer = {
    id,
    displayName: name,
    hasName: true,
    lifecycle: "active" as const,
    email: testEmailAddress("installed-list-export"),
    phone: "+420 777 000 000",
  };
  return {
    customer: {
      customer,
      customerId: id,
      marketingConsent: "active",
      reservationCount: 3,
      lastActivityAt: "2026-08-01T07:35:00Z",
    },
    reservation: {
      id: workspaceReservationIdSchema.make(
        "01980000-0000-7000-8000-000000000401"
      ),
      dotyposReservationId: null,
      customerId: id,
      customer,
      liveDetailsAvailable: true,
      startsAt: "2026-08-20T08:00:00Z",
      endsAt: "2026-08-20T10:00:00Z",
      setupStartsAt: null,
      date: "2026-08-20",
      type: "meeting-room",
      product: { kind: "meeting-room" },
      typeLabel: "Meeting room",
      purpose: "business",
      status: { code: "complete", group: "complete", label: "Complete" },
      statusNote: null,
      statusNoteCode: null,
      createdAt: "2026-08-01T07:30:00Z",
      latestPayment: null,
      updatedAt: "2026-08-01T07:35:00Z",
    },
  };
};

type ExportReads = Pick<
  AdministrationCustomerReads["Service"],
  "exportCustomers"
> &
  Pick<AdministrationReservationReads["Service"], "exportReservations">;

interface InstalledExportsApiOptions
  extends AdministratorSessionOptions,
    ExportReads {}

type RecordedExport =
  | {
      readonly list: "customers";
      readonly input: AdministrationCustomerExportInput;
    }
  | {
      readonly list: "reservations";
      readonly input: AdministrationReservationExportInput;
    };

type Disposables = (() => Promise<void>)[];

/** The paired API's real export handlers behind its real administrator gate. */
const serveInstalledExportsApi = (
  expected: PreviewProofTarget,
  options: InstalledExportsApiOptions,
  disposables: Disposables
) => {
  const access = recordAdministratorAccess(options);
  const exports: RecordedExport[] = [];
  const customers = adminCustomersRpcHandlersOver(
    Layer.merge(
      Layer.mock(AdministrationCustomerReads)({
        exportCustomers: (input) =>
          Effect.suspend(() => {
            exports.push({ list: "customers", input });
            return options.exportCustomers(input);
          }),
      }),
      Layer.mock(AdministrationCustomerDirectory)({})
    )
  );
  const reservations = adminReservationsRpcHandlersOver(
    Layer.mock(AdministrationReservationReads)({
      exportReservations: (input) =>
        Effect.suspend(() => {
          exports.push({ list: "reservations", input });
          return options.exportReservations(input);
        }),
    }),
    {
      administration: Layer.mock(ReservationAdministrationService)({}),
      access: Layer.mock(ReservationAccessAdministration)({}),
      withdrawals: Layer.mock(WithdrawalService)({}),
    }
  );
  return {
    access,
    exports,
    answer: serveAdministrationApi(expected, disposables, (path) =>
      RpcServer.layerHttp({
        group: AdminCustomersRpcs.merge(AdminReservationsRpcs),
        path,
        protocol: "http",
        disableFatalDefects: true,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            customers,
            reservations,
            access.layer,
            WorkspaceRpcSerialization,
            Logger.layer([])
          )
        )
      )
    ),
  };
};

type List = RecordedExport["list"];
type ExportRoute = (
  request: Request,
  context: { readonly params: Promise<{ readonly locale: string }> }
) => Promise<Response>;

interface ExportRequest {
  readonly cookie?: string;
  readonly locale?: string;
  readonly query?: string;
}

const requestExport = (
  origin: string,
  list: string,
  GET: ExportRoute,
  {
    cookie = syntheticSessionCookie,
    locale = "en-US",
    query = "",
  }: ExportRequest = {}
) => {
  const request = new Request(
    `${origin}/${locale}/admin/${list}/export${query}`,
    { headers: cookie ? { cookie } : {} }
  );
  return {
    request,
    respond: () => GET(request, { params: Promise.resolve({ locale }) }),
  };
};

/** Installed websites whose paired APIs serve one host's synthetic rows. */
const installedExportFixtures = () => {
  const { disposables, openAdministrationPreview } =
    administrationPreviewFixtures();
  const ownRows = exportRows("=Own Preview Customer");
  const openPreview = (
    target: PreviewProofTarget = own,
    options: Partial<InstalledExportsApiOptions> = {},
    rows = ownRows
  ) =>
    openAdministrationPreview(
      target,
      serveInstalledExportsApi(
        target,
        {
          getSession: syntheticSession(),
          exportCustomers: () => Effect.succeed([rows.customer]),
          exportReservations: () => Effect.succeed([rows.reservation]),
          ...options,
        },
        disposables
      )
    );
  const openPartialPreview = (
    shape: Parameters<typeof servePartialExportsApi>[1]
  ) =>
    openAdministrationPreview(
      own,
      servePartialExportsApi(
        own,
        shape,
        ownRows,
        disposables,
        recordAdministratorAccess({ getSession: syntheticSession() })
      )
    );
  const exportInstalled = (
    preview: Pick<
      Awaited<ReturnType<typeof openPreview>>,
      "origin" | "session"
    >,
    list: string,
    GET: ExportRoute,
    options?: ExportRequest
  ) => {
    const { request, respond } = requestExport(
      preview.origin,
      list,
      GET,
      options
    );
    return withPreviewFrontendSession(preview.session, request, respond);
  };
  return { exportInstalled, openPreview, openPartialPreview, ownRows };
};

const readCsv = async (response: Response) => {
  expect(response.status).toBe(200);
  const bytes = new Uint8Array(await response.arrayBuffer());
  expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  return new TextDecoder().decode(bytes.slice(3)).split("\r\n");
};

/** The whole answer to a refused or failed export, which never holds a file. */
const readExportFailure = async (response: Response) => {
  expect(response.headers.get("Content-Disposition")).toBeNull();
  expect(response.headers.get("Content-Type")).toContain("application/json");
  return { status: response.status, body: await response.json() };
};
const exportNotFound = { status: 404, body: { error: "Not found" } };
const exportFailed = { status: 500, body: { error: "The export failed." } };

/**
 * How a list's real export route behaves on an installed website. Run it from
 * the route's test, which counts what the website read on its own.
 */
const describeInstalledListExport = ({
  GET,
  czech,
  file,
  list,
  queries,
}: {
  readonly GET: ExportRoute;
  readonly czech: { readonly header: string; readonly row: string };
  /** The records of the English file for the one synthetic row. */
  readonly file: { readonly filename: string; readonly records: string[] };
  readonly list: List;
  readonly queries: readonly {
    readonly query: string;
    readonly input: RecordedExport["input"];
  }[];
}) =>
  describe(`installed ${list} export`, () => {
    const { openPreview, openPartialPreview, ownRows, ...fixtures } =
      installedExportFixtures();
    const workspaceLogs = captureWorkspaceLogs();
    const exportInstalled = (
      preview: Parameters<typeof fixtures.exportInstalled>[0],
      options?: ExportRequest
    ) => fixtures.exportInstalled(preview, list, GET, options);
    const reads = (
      read: () => Effect.Effect<never, AdministrationListSourceUnavailableError>
    ) => ({ exportCustomers: read, exportReservations: read });

    afterEach(() => {
      expect(access.reads()).toBe(0);
      expect(readRows).not.toHaveBeenCalled();
      expect(readRelease).not.toHaveBeenCalled();
      const logged = JSON.stringify(workspaceLogs.records());
      for (const secret of [
        syntheticSessionCookie,
        syntheticAdministratorUser.email,
        testEmailAddress("installed-list-export"),
      ]) {
        expect(logged.includes(secret)).toBe(false);
      }
      workspaceLogs.reset();
    });

    test("downloads the paired API's rows in the route locale", async () => {
      const preview = await openPreview();
      const [response, czechResponse] = await withAmbientEnv(
        { WORKSPACE_ADMIN_TRANSPORT: "local" },
        () =>
          Promise.all([
            exportInstalled(preview, { cookie: syntheticNoisyCookies }),
            exportInstalled(preview, { locale: "cs-CZ" }),
          ])
      );

      expect(response.headers.get("Content-Type")).toBe(
        "text/csv; charset=utf-8"
      );
      expect(response.headers.get("Content-Disposition")).toBe(
        `attachment; filename="${file.filename}"`
      );
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(await readCsv(response)).toEqual([...file.records, ""]);
      const [czechHeader, czechRow] = await readCsv(czechResponse);
      expect(czechHeader).toStartWith(czech.header);
      expect(czechRow).toContain(czech.row);

      expect(preview.api.access.forwardedCookies).toEqual([
        syntheticSessionCookie,
        syntheticSessionCookie,
      ]);
      expect(preview.api.access.grantLookups).toHaveLength(2);
      expect(preview.api.access.actionLog.actions()).toEqual([]);
      const calls = preview.world.envelopes.filter(
        ({ method }) => method === "POST"
      );
      expect(calls).toHaveLength(2);
      for (const call of calls) {
        expect(call).toMatchObject({
          authorized: true,
          bound: true,
          privateRequest: true,
        });
      }
    });

    test("sends unpaged filters, order and dates and lets the paired API decide pass visibility", async () => {
      const preview = await openPreview();
      for (const { query } of queries) {
        const response = await exportInstalled(preview, { query });
        expect(response.status).toBe(200);
      }
      expect(preview.api.exports.map(({ input }) => input)).toEqual(
        queries.map(({ input }) => input)
      );
    });

    const refusals: readonly {
      readonly caller: string;
      readonly options: Partial<InstalledExportsApiOptions>;
      readonly request?: ExportRequest;
    }[] = [
      { caller: "a guest", options: {}, request: { cookie: "" } },
      {
        caller: "an expired session",
        options: { getSession: async () => null },
      },
      {
        caller: "an unverified email",
        options: { getSession: syntheticSession({ emailVerified: false }) },
      },
      {
        caller: "an account pending deletion",
        options: {
          getSession: syntheticSession({ deletionRequestedAt: new Date(0) }),
        },
      },
      {
        caller: "a review account",
        options: { isReviewAccount: () => Effect.succeed(true) },
      },
      {
        caller: "an account without the grant",
        options: { hasGrant: () => Effect.succeed(false) },
      },
      {
        caller: "a grant the paired API can't read",
        options: {
          hasGrant: () =>
            Effect.fail(
              new EffectDrizzleQueryError({
                query: "select 1",
                params: [],
                cause: Cause.fail(new Error("synthetic grant outage")),
              })
            ),
        },
      },
    ];
    test.each(refusals)(
      "hides itself from $caller, though the website has a local administrator",
      async ({ options, request }) => {
        const preview = await openPreview(own, options);
        const response = await exportInstalled(preview, request);
        expect(await readExportFailure(response)).toEqual(exportNotFound);
        // The paired API made the decision, before its handler.
        expect(
          preview.world.envelopes.filter(({ method }) => method === "POST")
        ).toHaveLength(1);
        expect(preview.api.exports).toEqual([]);
      }
    );

    test("checks the grant again on every download", async () => {
      let granted = true;
      const preview = await openPreview(own, {
        hasGrant: () => Effect.sync(() => granted),
      });
      expect((await exportInstalled(preview)).status).toBe(200);
      granted = false;
      expect(await readExportFailure(await exportInstalled(preview))).toEqual(
        exportNotFound
      );
      expect(preview.api.exports).toHaveLength(1);
    });

    test("answers 503 without a file when Dotypos can't complete the list, and 500 when the paired API fails", async () => {
      const unread = await openPreview(
        own,
        reads(() =>
          Effect.fail(
            new AdministrationListSourceUnavailableError({
              cause: new Error("synthetic Dotypos outage"),
              source: "customer-details",
            })
          )
        )
      );
      expect(await readExportFailure(await exportInstalled(unread))).toEqual({
        status: 503,
        body: {
          error: "Dotypos details for the export are unavailable.",
          code: "administration_list_source_unavailable",
        },
      });

      const crashed = await openPreview(
        own,
        reads(() => Effect.die(new Error("synthetic crash")))
      );
      expect(await readExportFailure(await exportInstalled(crashed))).toEqual(
        exportFailed
      );
    });

    test("refuses a reply marked partial, or with one incomplete row, instead of writing the rest", async () => {
      for (const shape of ["partial-page", "incomplete-row"] as const) {
        const preview = await openPartialPreview(shape);
        const response = await exportInstalled(preview);
        expect(await readExportFailure(response)).toEqual(exportFailed);
        expect(preview.api.replies()).toBe(1);
      }
    });

    test("refuses an unknown locale, a late request and a closed installation without calling the paired API", async () => {
      const preview = await openPreview();
      expect(
        await readExportFailure(
          await exportInstalled(preview, { locale: "xx-XX" })
        )
      ).toEqual(exportNotFound);

      // Work that outlives its response stays in the finished request's scope.
      const { request, respond } = requestExport(preview.origin, list, GET);
      const release = Promise.withResolvers<void>();
      const { late } = await withPreviewFrontendSession(
        preview.session,
        request,
        async () => ({ late: release.promise.then(respond) })
      );
      release.resolve();
      expect(await readExportFailure(await late)).toEqual(exportNotFound);

      const closed = await withPreviewFrontendSession(
        preview.session,
        request,
        async () => {
          await preview.close();
          return respond();
        }
      );
      expect(await readExportFailure(closed)).toEqual(exportNotFound);
      expect(preview.api.exports).toEqual([]);
    });

    test("keeps two hosts' rows and grants apart for the same session", async () => {
      const both = makeGate();
      const siblingRows = exportRows("Sibling Preview Customer");
      let siblingGranted = true;
      let concurrent = true;
      const meet = () => (concurrent ? Effect.promise(both) : Effect.undefined);
      const openHost = (
        target: PreviewProofTarget,
        rows: typeof ownRows,
        hasGrant: InstalledExportsApiOptions["hasGrant"]
      ) =>
        openPreview(target, {
          hasGrant,
          exportCustomers: () => Effect.as(meet(), [rows.customer]),
          exportReservations: () => Effect.as(meet(), [rows.reservation]),
        });
      const first = await openHost(own, ownRows, () => Effect.succeed(true));
      const second = await openHost(sibling, siblingRows, () =>
        Effect.sync(() => siblingGranted)
      );

      const [ownFile, siblingFile] = await Promise.all([
        exportInstalled(first).then(readCsv),
        exportInstalled(second).then(readCsv),
      ]);
      expect(ownFile[1]).toContain("Own Preview Customer");
      expect(siblingFile[1]).toContain("Sibling Preview Customer");

      concurrent = false;
      siblingGranted = false;
      const [kept, revoked] = await Promise.all([
        exportInstalled(first).then(readCsv),
        exportInstalled(second).then(readExportFailure),
      ]);
      expect(kept[1]).toContain("Own Preview Customer");
      expect(revoked).toEqual(exportNotFound);
      expect(first.api.exports).toHaveLength(2);
      expect(second.api.exports).toHaveLength(1);
    });
  });

const access = mockAdministratorAccess();
const { defineAdministrationListExportRoute } = await import(
  "@/features/administration/list-export.server"
);
const { exportInstalled, openPreview } = installedExportFixtures();

const readRows = mock(() => Effect.succeed([]));
const { AdministrationService: LocalAdministration } = await import(
  "@/features/administration/administration.service"
);
LocalAdministration.Live = Layer.mock(LocalAdministration)({
  exportCustomers: readRows,
  exportReservations: readRows,
});
const releaseGate = await import(
  "@/features/passes/backend/cowork-passes-release-gate"
);
const readRelease = mock(() =>
  releaseGate.CoworkPassesReleaseGate.fromDecision(true)
);
mock.module("@/features/passes/backend/cowork-passes-release-gate", () => ({
  ...releaseGate,
  CoworkPassesReleaseGateForRun: Layer.unwrap(Effect.sync(readRelease)),
}));
const customers = await import("./customers/export/route");
const reservations = await import("./reservations/export/route");

beforeEach(() => {
  setSystemTime(new Date("2026-08-11T10:00:00Z"));
  access.reset();
  readRows.mockClear();
  readRelease.mockClear();
});
afterEach(() => setSystemTime());

test("a list without a protected export stays closed on an installed website and open on its own", async () => {
  const preview = await openPreview();
  const GET = defineAdministrationListExportRoute({
    columns: () => [],
    name: "unsupported",
    rows: readRows,
  });

  const installed = await exportInstalled(preview, "unsupported", GET);
  expect(await readExportFailure(installed)).toEqual(exportNotFound);
  expect(readRows).not.toHaveBeenCalled();
  expect(access.reads()).toBe(0);
  expect(preview.api.exports).toEqual([]);

  const ordinary = await GET(
    new Request("https://deskohub.test/en-US/admin/unsupported/export"),
    { params: Promise.resolve({ locale: "en-US" }) }
  );
  expect(ordinary.status).toBe(200);
  expect(readRows).toHaveBeenCalledTimes(1);
});

describeInstalledListExport({
  GET: customers.GET,
  list: "customers",
  file: {
    filename: "customers-2026-08-11.csv",
    records: [
      "Dotypos customer ID,Name,Email,Phone,Reservations,Last activity,Marketing consent",
      `synthetic-export-customer,'=Own Preview Customer,${testEmailAddress("installed-list-export")},'+420 777 000 000,3,2026-08-01 09:35,Granted`,
    ],
  },
  czech: { header: "ID zákazníka v Dotyposu,Jméno,", row: ",Udělen" },
  queries: [
    {
      query:
        "?marketingConsent=withdrawn&sort=reservations&direction=asc&from=2026-08-31&to=2026-08-01&page=3",
      input: {
        direction: "asc",
        from: "2026-08-01",
        marketingConsent: "withdrawn",
        sort: "reservations",
        to: "2026-08-31",
      },
    },
    {
      query: "?marketingConsent=unknown",
      input: { direction: "desc", sort: "activity" },
    },
  ],
});

describeInstalledListExport({
  GET: reservations.GET,
  list: "reservations",
  file: {
    filename: "reservations-2026-08-11.csv",
    records: [
      "Reservation ID,Dotypos booking ID,Start,End,Early setup from,Status,Attention,Dotypos customer ID,Customer,Email,Phone,Product,Created,Payment status,Payment amount,Payment currency",
      `01980000-0000-7000-8000-000000000401,,2026-08-20 10:00,2026-08-20 12:00,,Complete,,synthetic-export-customer,'=Own Preview Customer,${testEmailAddress("installed-list-export")},'+420 777 000 000,Meeting Room,2026-08-01 09:30,,,`,
    ],
  },
  czech: {
    header: "ID rezervace,ID rezervace v Dotyposu,",
    row: "synthetic-export-customer",
  },
  queries: [
    {
      query:
        "?customerId=synthetic-export-customer&status=complete&type=office&sort=date&direction=asc&from=2026-08-01&to=2026-08-31&page=3&includePassDays=true",
      input: {
        customerId: DotyposCustomerIdSchema.make("synthetic-export-customer"),
        direction: "asc",
        from: "2026-08-01",
        sort: "date",
        status: "complete",
        to: "2026-08-31",
        type: "office",
      },
    },
    {
      query: "?status=unknown",
      input: { direction: "desc", from: "2026-01-01", sort: "created" },
    },
  ],
});
