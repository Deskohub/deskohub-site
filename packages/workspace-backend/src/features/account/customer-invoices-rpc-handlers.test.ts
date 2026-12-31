import { describe, expect, test } from "bun:test";
import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import {
  CustomerInvoicesRpcs,
  layerCallerContextClient,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Layer, Option, Result } from "effect";
import { RpcTest } from "effect/rpc";
import { SqlClient } from "effect/sql";
import { WorkspaceDatabase } from "../../db/database.service";
import {
  databaseClient,
  databasePostgresLayer,
} from "../../db/database-client";
import { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import { makeRecordingAdvisoryLock } from "../../db/postgres-advisory-lock.test-utils";
import { makeRecordingWorkspaceDatabase } from "../../db/recording-database.test-utils";
import { previewTaskPublication } from "../../shared/backend/queue/preview-task-publication";
import { previewExternalProviders } from "../../shared/preview-external-providers";
import { makePreviewHarness } from "../../shared/preview-external-providers.test-utils";
import {
  bindingFor,
  configured,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
  withAmbientEnv,
} from "../../shared/preview-runtime.test-utils";
import {
  capturedCloudLog,
  expectNothingPersonal,
} from "../../shared/testing/cloud-log-fixtures";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import { checkRefusedInvoiceHosts } from "../accounting/installed-invoice-host.test-utils";
import { forbidCheckoutNetwork } from "../checkout/checkout-payment-host.test-utils";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import {
  RequireCustomerLive,
  WorkspaceSessionAuthority,
} from "./auth/rpc-session";
import { CustomerInvoicesRpcHandlers } from "./customer-invoices-rpc-handlers";

forbidCheckoutNetwork();

// A pool that never connects: a signed-out caller is refused before any query.
const untouchedDatabase = Layer.merge(
  Layer.effect(
    WorkspaceDatabase,
    Effect.map(databaseClient, WorkspaceDatabase.make)
  ),
  Layer.effect(
    WorkspaceDatabaseAdvisoryLock,
    Effect.map(SqlClient.SqlClient, (client) =>
      WorkspaceDatabaseAdvisoryLock.make({ client, maxConnections: 1 })
    )
  )
).pipe(
  Layer.provide(
    databasePostgresLayer({
      connectionString: "postgres://127.0.0.1:1/synthetic",
      maxConnections: 1,
      applicationName: "customer-invoices-rpc-handlers-test",
    })
  )
);

const syntheticDotyposSettings: Settings = {
  DOTYPOS_API_URL: "https://dotypos.invalid",
  DOTYPOS_API_TIMEOUT: "1000",
  DOTYPOS_BRANCH_ID: "1",
  DOTYPOS_CLIENT_ID: "synthetic-client",
  DOTYPOS_CLIENT_SECRET: "synthetic-secret",
  DOTYPOS_CLOUD_ID: "1",
  DOTYPOS_EMPLOYEE_ID: "1",
  DOTYPOS_REFRESH_TOKEN: "synthetic-refresh",
};

// The provider is configured but never asked: a signed-out caller stops first.
const syntheticDotyposConfig = ConfigProvider.layer(
  ConfigProvider.fromEnvRecord(syntheticDotyposSettings)
);

const invoicesClient = RpcTest.makeClient(CustomerInvoicesRpcs);

const signedOut = <A, E>(
  use: (client: Effect.Success<typeof invoicesClient>) => Effect.Effect<A, E>
) =>
  Effect.runPromise(
    invoicesClient.pipe(
      Effect.flatMap(use),
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          CustomerInvoicesRpcHandlers,
          CallerContextLive,
          RequireCustomerLive,
          layerCallerContextClient({
            correlationId: crypto.randomUUID(),
            locale: "cs-CZ",
            clientAddress: Option.none(),
            userAgent: Option.none(),
          })
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              untouchedDatabase,
              Layer.mock(ReviewAccounts, {}),
              syntheticDotyposConfig
            )
          )
        )
      )
    )
  );

const customerId = DotyposCustomerIdSchema.make("60111");
const customerEmail = testEmailAddress("customer-invoices-host");
const sessionCookie = "__Secure-better-auth.session_token=ada";
const createdAt = new Date("2026-01-01T00:00:00Z");

type CustomerInvoiceClient = Effect.Success<typeof invoicesClient>;

const allCustomerInvoiceCalls: readonly (readonly [
  string,
  (client: CustomerInvoiceClient) => Effect.Effect<unknown, unknown>,
])[] = [
  ["CustomerInvoices.list", (client) => client["CustomerInvoices.list"]()],
  [
    "CustomerInvoices.invoice",
    (client) =>
      client["CustomerInvoices.invoice"]({ invoiceId: "synthetic-invoice" }),
  ],
  [
    "CustomerInvoices.correctiveDocument",
    (client) =>
      client["CustomerInvoices.correctiveDocument"]({
        invoiceId: "synthetic-invoice",
      }),
  ],
  [
    "CustomerInvoices.partialCreditDocument",
    (client) =>
      client["CustomerInvoices.partialCreditDocument"]({
        invoiceId: "synthetic-invoice",
        creditNoteId: "synthetic-credit-note",
      }),
  ],
];

const runCustomerInvoices = async <A, E>(options: {
  readonly host: Layer.Layer<never>;
  readonly signedIn?: boolean;
  readonly call: (client: CustomerInvoiceClient) => Effect.Effect<A, E>;
}) => {
  const database = await makeRecordingWorkspaceDatabase((sql) => {
    const selected = sql.slice(0, sql.indexOf(" from "));
    const from = sql.slice(sql.indexOf(" from "));
    if (from.startsWith(' from "customer_accounts"')) {
      if (from.includes('"review"')) return [];
      return selected.includes('"dotypos_customer_id"') ? [[customerId]] : [];
    }
    if (from.startsWith(' from "auth"."user"')) {
      return [[customerEmail, null]];
    }
    return [];
  });
  const lock = makeRecordingAdvisoryLock();
  const log = capturedCloudLog();
  const session = Layer.succeed(WorkspaceSessionAuthority, {
    getSession: async () => ({
      user: {
        id: "account-ada",
        email: customerEmail,
        emailVerified: true,
        name: "Synthetic Customer",
        createdAt,
        updatedAt: createdAt,
        deletionRequestedAt: null,
      },
    }),
  });
  const reviews = Layer.mock(ReviewAccounts)({
    isReviewAccount: () => Effect.succeed(false),
  });

  const result = await Effect.runPromise(
    invoicesClient.pipe(
      Effect.flatMap(options.call),
      Effect.result,
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          CustomerInvoicesRpcHandlers,
          CallerContextLive,
          RequireCustomerLive,
          layerCallerContextClient({
            correlationId: crypto.randomUUID(),
            locale: "cs-CZ",
            clientAddress: Option.none(),
            userAgent: Option.none(),
            ...(options.signedIn !== false && { cookie: sessionCookie }),
          })
        ).pipe(
          Layer.provide(
            Layer.mergeAll(database.layer, lock.layer, reviews, session)
          ),
          Layer.provideMerge(Layer.merge(options.host, log.layer))
        )
      )
    )
  );
  return { result, database, log };
};

test("refuses a signed-out invoice list at the customer middleware", async () => {
  const failure = await signedOut((client) =>
    Effect.flip(client["CustomerInvoices.list"]())
  );
  expect(failure._tag).toBe("CallerUnauthenticated");
});

test("refuses a signed-out invoice read before touching the database", async () => {
  const failure = await signedOut((client) =>
    Effect.flip(
      client["CustomerInvoices.invoice"]({ invoiceId: "synthetic-invoice" })
    )
  );
  expect(failure._tag).toBe("CallerUnauthenticated");
});

test("refuses a signed-out corrective document read", async () => {
  const failure = await signedOut((client) =>
    Effect.flip(
      client["CustomerInvoices.correctiveDocument"]({
        invoiceId: "synthetic-invoice",
      })
    )
  );
  expect(failure._tag).toBe("CallerUnauthenticated");
});

test("refuses a signed-out partial credit document read", async () => {
  const failure = await signedOut((client) =>
    Effect.flip(
      client["CustomerInvoices.partialCreditDocument"]({
        invoiceId: "synthetic-invoice",
        creditNoteId: "synthetic-credit-note",
      })
    )
  );
  expect(failure._tag).toBe("CallerUnauthenticated");
});

describe("installed preview customer invoice host checks", () => {
  test("fails closed across all customer invoice RPCs on broken, partial, worker, forged, shadowed and unconfigured installed hosts without touching DB or Dotypos", async () => {
    await checkRefusedInvoiceHosts(
      syntheticDotyposSettings,
      async ({ label, host }) => {
        for (const [method, call] of allCustomerInvoiceCalls) {
          const run = await runCustomerInvoices({ host, call });
          expect(run.result, `${method}: ${label}`).toMatchObject({
            _tag: "Failure",
            failure: {
              _tag: "CustomerInvoicesLoadFailed",
              code: "account.authority",
            },
          });
          expect(
            run.database.statements,
            `${method} must not query DB: ${label}`
          ).toEqual([]);
          expect(run.log.lines.length, `${method} log: ${label}`).toBe(1);
          expect(run.log.lines[0], `${method} error log: ${label}`).toContain(
            '"severity":"ERROR"'
          );
          expectNothingPersonal(run.log.lines);
        }
      }
    );
  });

  test("fails closed when a valid installed preview API omits dotypos even with ambient DOTYPOS credentials", async () => {
    const runtime = runtimeFor(1884, "api");
    const host = Layer.merge(
      previewExternalProviders({
        binding: bindingFor(runtime),
        role: "api",
        checkoutPayment: "mock",
      }),
      configured({
        ...runtimeSettingsFor(runtime),
        ...syntheticDotyposSettings,
      })
    );

    await withAmbientEnv(syntheticDotyposSettings, async () => {
      for (const [method, call] of allCustomerInvoiceCalls) {
        const run = await runCustomerInvoices({ host, call });
        expect(run.result, method).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "CustomerInvoicesLoadFailed",
            code: "account.authority",
          },
        });
        expect(run.database.statements, `${method} DB`).toEqual([]);
        expect(run.log.lines).toHaveLength(1);
        expect(run.log.lines[0]).toContain('"severity":"ERROR"');
        expectNothingPersonal(run.log.lines);
      }
    });
  });

  test("preserves authenticated reads and live auth rules on a valid installed preview API host", async () => {
    const runtime = runtimeFor(1885, "api");
    const harness = makePreviewHarness("valid-installed-invoices");
    const host = Layer.mergeAll(
      previewExternalProviders({
        binding: bindingFor(runtime),
        role: "api",
        checkoutPayment: "mock",
        dotypos: harness.dotypos,
      }),
      previewTaskPublication(undefined),
      configured(runtimeSettingsFor(runtime))
    );

    const listRun = await runCustomerInvoices({
      host,
      call: (client) => client["CustomerInvoices.list"](),
    });
    expect(listRun.result).toEqual(Result.succeed([]));
    expect(listRun.database.statements.length).toBeGreaterThan(0);
    expect(
      listRun.log.lines.filter((line) => line.includes('"severity":"ERROR"'))
    ).toEqual([]);

    for (const [method, call] of allCustomerInvoiceCalls.slice(1)) {
      const docRun = await runCustomerInvoices({ host, call });
      expect(docRun.result, method).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "CustomerInvoiceNotFound" },
      });
      expect(docRun.database.statements.length, method).toBeGreaterThan(0);
      expect(
        docRun.log.lines.filter((line) => line.includes('"severity":"ERROR"')),
        method
      ).toEqual([]);
    }

    for (const [method, call] of allCustomerInvoiceCalls) {
      const signedOutRun = await runCustomerInvoices({
        host,
        signedIn: false,
        call,
      });
      expect(signedOutRun.result, `signed out ${method}`).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "CallerUnauthenticated" },
      });
      expect(
        signedOutRun.database.statements,
        `signed out ${method} DB`
      ).toEqual([]);
    }
  });

  test("preserves ordinary non-installed customer invoice reads", async () => {
    const host = configured(syntheticDotyposSettings);

    const listRun = await runCustomerInvoices({
      host,
      call: (client) => client["CustomerInvoices.list"](),
    });
    expect(listRun.result).toEqual(Result.succeed([]));
    expect(listRun.database.statements.length).toBeGreaterThan(0);
    expect(
      listRun.log.lines.filter((line) => line.includes('"severity":"ERROR"'))
    ).toEqual([]);

    for (const [method, call] of allCustomerInvoiceCalls.slice(1)) {
      const docRun = await runCustomerInvoices({ host, call });
      expect(docRun.result, method).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "CustomerInvoiceNotFound" },
      });
      expect(docRun.database.statements.length, method).toBeGreaterThan(0);
      expect(
        docRun.log.lines.filter((line) => line.includes('"severity":"ERROR"')),
        method
      ).toEqual([]);
    }
  });
});
