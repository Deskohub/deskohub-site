import { describe, expect, test } from "bun:test";
import {
  DotyposCustomerIdSchema,
  DotyposReservationIdSchema,
} from "@deskohub/dotypos";
import { NexiCorrelationIdSchema } from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import {
  checkoutAttemptKeySchema,
  checkoutSessionKeySchema,
  paymentAttemptIdSchema,
} from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { currencyCZK } from "@deskohub/workspace-domain/shared/money/currencies";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  Caller,
  layerCallerContextClient,
  ReservationInvoiceRpcs,
} from "@deskohub/workspace-rpc";
import { getColumns } from "drizzle-orm";
import { Effect, Layer, Option, Result, Schema } from "effect";
import { RpcTest } from "effect/rpc";
import {
  makeRecordingWorkspaceDatabase,
  rowValues,
} from "../../db/recording-database.test-utils";
import {
  type WorkspaceReservationRow,
  workspaceReservations,
} from "../../db/schema";
import { previewTaskPublication } from "../../shared/backend/queue/preview-task-publication";
import { previewExternalProviders } from "../../shared/preview-external-providers";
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
  crash,
  expectNothingPersonal,
  personal,
} from "../../shared/testing/cloud-log-fixtures";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import { forbidCheckoutNetwork } from "../checkout/checkout-payment-host.test-utils";
import {
  createReservationAccessCookieCapability,
  getReservationAccessCookieName,
  sealReservationAccessCookie,
} from "../reservation/backend/reservation-access-cookie";
import {
  accountingDocumentSnapshotSchema,
  encodeStoredAccountingDocumentSnapshot,
} from "./accounting-document-snapshot-schema";
import { ReservationInvoiceService } from "./backend/reservation-invoice.service";
import {
  checkRefusedInvoiceHosts,
  invoiceCaller,
} from "./installed-invoice-host.test-utils";
import { workspaceAccountingSupplier } from "./reservation-accounting-snapshot";
import {
  manageReservationInvoiceOver,
  ReservationInvoiceRpcHandlers,
} from "./reservation-invoice-rpc-handlers";

forbidCheckoutNetwork();

const orderId = workspaceReservationIdSchema.make("reservation-synthetic");
const paymentAttemptId = paymentAttemptIdSchema.make(
  "0c6f7c38-55bb-4a6e-9d2e-0b8f3b5e7a11"
);
const dotyposCustomerId = DotyposCustomerIdSchema.make("60111");
const dotyposReservationId = DotyposReservationIdSchema.make("70111");
const authorAccountId = customerAccountIdSchema.make("account-synthetic");
const bookingSecret = "synthetic-reservation-access-secret-32-bytes";
const snapshotKeyId = "KEY_1";
const snapshotKey = "synthetic-snapshot-key-value";
const address = {
  line1: "Synthetic street 1",
  city: "Prague",
  postalCode: "11000",
  country: "CZ",
};

const ambientDotyposSettings: Settings = {
  DOTYPOS_API_URL: "https://dotypos.invalid",
  DOTYPOS_API_TIMEOUT: "1000",
  DOTYPOS_BRANCH_ID: "1",
  DOTYPOS_CLIENT_ID: "synthetic-client",
  DOTYPOS_CLIENT_SECRET: "synthetic-secret",
  DOTYPOS_CLOUD_ID: "1",
  DOTYPOS_EMPLOYEE_ID: "1",
  DOTYPOS_REFRESH_TOKEN: "synthetic-refresh",
};

const bookingConfigSettings: Settings = {
  RESERVATION_ACCESS_TOKEN_SECRET: bookingSecret,
  ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: snapshotKeyId,
  [`ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_${snapshotKeyId}`]: snapshotKey,
};

const signedBookingCookieHeader = async (
  locale: "cs-CZ" | "en-US" = "cs-CZ",
  secret = bookingSecret
) => {
  const token = await Effect.runPromise(
    createReservationAccessCookieCapability({ orderId, locale }).pipe(
      Effect.flatMap((capability) =>
        sealReservationAccessCookie({ orderId, capability }, { secret })
      )
    )
  );
  return `${getReservationAccessCookieName(orderId)}=${token}`;
};

const instant = Temporal.Instant.from("2026-06-01T10:00:00Z");

const syntheticReservationRow: WorkspaceReservationRow = {
  id: orderId,
  passId: null,
  serviceDate: null,
  passDayTableId: null,
  passDayHoldRequestedAt: null,
  passDayHoldGeneration: null,
  checkoutSessionKey: checkoutSessionKeySchema.make("synthetic-session"),
  checkoutAttemptKey: checkoutAttemptKeySchema.make("synthetic-attempt"),
  correlationId: NexiCorrelationIdSchema.make("synthetic-correlation"),
  dotyposCustomerId,
  authorAccountId,
  agentClientId: null,
  agentSelectionKey: null,
  reservationPurpose: "personal",
  dotyposReservationId,
  reservationState: "confirmed",
  paymentState: "paid",
  fulfillmentState: "fulfilled",
  activePaymentAttemptId: paymentAttemptId,
  activeCustomerEmailDeliveryId: null,
  activeCustomerEmailDeliveryLocale: null,
  activeCustomerEmailDeliveryOpenSpaceTables: null,
  accessDeliveryRefreshAt: null,
  accessDeliveryRefreshAfterAccepted: false,
  reservationDetails: {
    kind: "cowork",
    entryTier: "open-space",
    coffee: false,
  },
  reservationContactAttends: null,
  locale: "cs-CZ",
  paymentReturnTarget: null,
  reservationHoldExpiresAt: null,
  reservationHoldExpiredAt: null,
  reservationCreatedAt: instant,
  reservationConfirmedAt: instant,
  reservationCancelledAt: null,
  cancellationCause: null,
  cancellationEmailSentAt: null,
  dotyposCancellationSeenAt: null,
  paidAt: instant,
  fulfilledAt: instant,
  fulfillmentFailedAt: null,
  holdOutcome: null,
  failureCode: null,
  fulfillmentEmailFailed: false,
  fulfillmentFailureCode: null,
  createdAt: instant,
  updatedAt: instant,
};

const syntheticSnapshot = Schema.decodeUnknownSync(
  accountingDocumentSnapshotSchema
)({
  workspaceReservationId: orderId,
  dotyposReservationId,
  dotyposCustomerId,
  locale: "cs-CZ",
  supplier: workspaceAccountingSupplier,
  buyer: {
    kind: "person",
    legalName: personal.name,
  },
  billing: {
    purpose: "personal",
    invoice: "none",
  },
  delivery: {
    email: testEmailAddress("invoice-host"),
  },
  reservation: {
    kind: "cowork",
    date: plainDateStringSchema.make("2026-06-10"),
  },
  quote: {
    items: [
      {
        type: "cowork",
        tier: "open-space",
        amount: currencyCZK(25_000),
      },
    ],
    fingerprint: "synthetic-fingerprint",
    payment: {
      expectedPrice: currencyCZK(25_000),
      undiscountedPrice: currencyCZK(25_000),
      discounts: [],
    },
  },
});

const storedSnapshotJson = JSON.stringify(
  encodeStoredAccountingDocumentSnapshot(syntheticSnapshot)
);

const reservationDetailsIndex = Object.keys(
  getColumns(workspaceReservations)
).indexOf("reservationDetails");
const reservationRowValues = rowValues(
  workspaceReservations,
  syntheticReservationRow
).with(reservationDetailsIndex, syntheticReservationRow.reservationDetails);

const makeInvoiceStateDatabase = () =>
  makeRecordingWorkspaceDatabase((sql) => {
    if (
      sql.includes('from "workspace_reservations"') &&
      !sql.includes('"contract_withdrawals"')
    ) {
      return [reservationRowValues];
    }
    if (sql.includes('from "accounting_document_snapshots"')) {
      return sql.includes("pgp_sym_decrypt")
        ? [[storedSnapshotJson]]
        : [[snapshotKeyId]];
    }
    return [];
  });

const makeInvoiceClient = () => RpcTest.makeClient(ReservationInvoiceRpcs);

const runInvoiceRpc = async <A, E>(options: {
  readonly host: Layer.Layer<never>;
  readonly cookie?: string;
  readonly signedIn?: boolean;
  readonly locale?: "cs-CZ" | "en-US";
  readonly call: (
    client: Effect.Success<ReturnType<typeof makeInvoiceClient>>
  ) => Effect.Effect<A, E>;
}) => {
  const database = await makeInvoiceStateDatabase();
  const caller = invoiceCaller(database);
  const cookie = options.signedIn
    ? [options.cookie, caller.cookie].filter(Boolean).join("; ")
    : options.cookie;
  const log = capturedCloudLog();
  const result = await Effect.runPromise(
    makeInvoiceClient().pipe(
      Effect.flatMap(options.call),
      Effect.result,
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          ReservationInvoiceRpcHandlers,
          CallerContextLive,
          layerCallerContextClient({
            correlationId: crypto.randomUUID(),
            locale: options.locale ?? "cs-CZ",
            clientAddress: Option.none(),
            userAgent: Option.none(),
            ...(cookie !== undefined && { cookie }),
          })
        ).pipe(
          Layer.provide(Layer.merge(database.layer, caller.layer)),
          Layer.provideMerge(Layer.merge(options.host, log.layer))
        )
      )
    )
  );
  return { result, database, log, sessionReads: caller.reads() };
};

const manage = (
  management: Layer.Layer<ReservationInvoiceService>,
  request: Parameters<ReturnType<typeof manageReservationInvoiceOver>>[0],
  log = capturedCloudLog(),
  host: Layer.Layer<never> = Layer.empty,
  cookie?: string
) =>
  Effect.runPromise(
    Effect.result(manageReservationInvoiceOver(management)(request)).pipe(
      Effect.provideService(Caller, {
        correlationId: crypto.randomUUID(),
        locale: "cs-CZ",
        clientAddress: Option.none(),
        userAgent: Option.none(),
        cookie:
          cookie ??
          `${getReservationAccessCookieName(orderId)}=synthetic-access`,
      }),
      Effect.provide(Layer.merge(host, log.layer))
    )
  );

const validInstalledApiHost = (
  prNumber: number,
  extraSettings: Settings = {},
  extraLayer: Layer.Layer<never> = Layer.empty
) => {
  const runtime = runtimeFor(prNumber, "api");
  return Layer.mergeAll(
    previewExternalProviders({
      binding: bindingFor(runtime),
      role: "api",
      checkoutPayment: "mock",
    }),
    configured({
      ...runtimeSettingsFor(runtime),
      ...bookingConfigSettings,
      ...extraSettings,
    }),
    extraLayer
  );
};

test("resends the invoice for the caller's reservation access", async () => {
  const requests: unknown[] = [];
  const result = await manage(
    Layer.mock(ReservationInvoiceService)({
      resendPostOrderInvoice: (access) =>
        Effect.sync(() => {
          requests.push(access);
        }),
    }),
    { operation: "resend", orderId }
  );
  expect(result).toEqual(Result.succeed({ status: "resent" }));
  expect(requests).toEqual([
    { orderId, locale: "cs-CZ", accessCookie: "synthetic-access" },
  ]);
});

test("creates the invoice for a valid buyer address", async () => {
  const requests: unknown[] = [];
  const result = await manage(
    Layer.mock(ReservationInvoiceService)({
      createPostOrderInvoice: (input) =>
        Effect.sync(() => {
          requests.push(input);
          return { status: "created" as const, delivered: true };
        }),
    }),
    { operation: "create", orderId, address }
  );
  expect(result).toEqual(
    Result.succeed({ status: "created", delivered: true })
  );
  expect(requests).toEqual([
    { orderId, locale: "cs-CZ", accessCookie: "synthetic-access", address },
  ]);
});

test("refuses an invalid buyer address without creating an invoice", async () => {
  let created = false;
  const log = capturedCloudLog();
  const result = await manage(
    Layer.mock(ReservationInvoiceService)({
      createPostOrderInvoice: () =>
        Effect.sync(() => {
          created = true;
          return { status: "created" as const, delivered: true };
        }),
    }),
    { operation: "create", orderId, address: { ...address, country: "XX" } },
    log
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ReservationInvoiceUnavailable" },
  });
  expect(created).toBe(false);
  expect(log.lines).toEqual([]);
});

test("reads a management failure as the invoice being unavailable and logs why", async () => {
  const log = capturedCloudLog();
  const result = await manage(
    Layer.mock(ReservationInvoiceService)({
      resendPostOrderInvoice: () => Effect.die(crash()),
    }),
    { operation: "resend", orderId },
    log
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ReservationInvoiceUnavailable" },
  });
  expect(log.lines).toHaveLength(1);
  expect(log.lines[0]).toContain('"severity":"ERROR"');
  expect(log.lines[0]).toContain('"errorType":"RangeError"');
  expectNothingPersonal(log.lines);
});

describe("installed preview invoice host checks", () => {
  test("fails closed for broken, partial, worker, forged, shadowed and unconfigured installed hosts before reading or building management", async () => {
    const cookie = await signedBookingCookieHeader("cs-CZ");
    await checkRefusedInvoiceHosts(
      { ...bookingConfigSettings, ...ambientDotyposSettings },
      async ({ label, host }) => {
        const stateRun = await runInvoiceRpc({
          host,
          signedIn: true,
          cookie,
          call: (client) => client["ReservationInvoice.state"]({ orderId }),
        });
        expect(stateRun.result, `state: ${label}`).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "ReservationInvoiceUnavailable" },
        });
        expect(stateRun.sessionReads, `state session: ${label}`).toBe(0);
        expect(
          stateRun.database.statements,
          `state must not query DB: ${label}`
        ).toEqual([]);
        expect(stateRun.log.lines.length, `state log: ${label}`).toBe(1);
        expect(stateRun.log.lines[0], `state error log: ${label}`).toContain(
          '"severity":"ERROR"'
        );
        expectNothingPersonal(stateRun.log.lines);

        let builds = 0;
        let resendCalls = 0;
        let createCalls = 0;
        const trackedManagement = Layer.effect(
          ReservationInvoiceService,
          Effect.sync(() => {
            builds += 1;
            return {
              planRestoredInvoice: () => Effect.die("unused"),
              issueRestoredInvoice: () => Effect.die("unused"),
              issueAfterFulfillment: () => Effect.die("unused"),
              getPostOrderState: () => Effect.die("unused"),
              resendPostOrderInvoice: () =>
                Effect.sync(() => {
                  resendCalls += 1;
                }),
              createPostOrderInvoice: () =>
                Effect.sync(() => {
                  createCalls += 1;
                  return { status: "created" as const, delivered: true };
                }),
            };
          })
        );

        const resendLog = capturedCloudLog();
        const resendResult = await manage(
          trackedManagement,
          { operation: "resend", orderId },
          resendLog,
          host,
          cookie
        );
        expect(resendResult, `manage resend: ${label}`).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "ReservationInvoiceUnavailable" },
        });
        expect(builds, `resend must not build management: ${label}`).toBe(0);
        expect(resendCalls, `resend must not run: ${label}`).toBe(0);
        expect(resendLog.lines.length, `resend log: ${label}`).toBe(1);
        expect(resendLog.lines[0], `resend error log: ${label}`).toContain(
          '"severity":"ERROR"'
        );
        expectNothingPersonal(resendLog.lines);

        const createLog = capturedCloudLog();
        const createResult = await manage(
          trackedManagement,
          { operation: "create", orderId, address },
          createLog,
          host,
          cookie
        );
        expect(createResult, `manage create: ${label}`).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "ReservationInvoiceUnavailable" },
        });
        expect(builds, `create must not build management: ${label}`).toBe(0);
        expect(createCalls, `create must not run: ${label}`).toBe(0);
        expect(createLog.lines.length, `create log: ${label}`).toBe(1);
        expectNothingPersonal(createLog.lines);

        const rpcManage = await runInvoiceRpc({
          host,
          signedIn: true,
          cookie,
          call: (client) =>
            client["ReservationInvoice.manage"]({
              operation: "resend",
              orderId,
            }),
        });
        expect(rpcManage.result, `rpc manage: ${label}`).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "ReservationInvoiceUnavailable" },
        });
        expect(rpcManage.sessionReads, `manage session: ${label}`).toBe(0);
        expect(
          rpcManage.database.statements,
          `rpc manage must not query DB: ${label}`
        ).toEqual([]);
        expect(rpcManage.log.lines.length, `rpc manage log: ${label}`).toBe(1);
        expectNothingPersonal(rpcManage.log.lines);
      }
    );
  });

  test("preserves reads, signed cookie and locale rules, and per-call management on a valid installed preview API host", async () => {
    const cookie = await signedBookingCookieHeader("cs-CZ");
    const host = validInstalledApiHost(
      1881,
      {},
      previewTaskPublication(undefined)
    );

    const stateRun = await runInvoiceRpc({
      host,
      signedIn: true,
      cookie,
      locale: "cs-CZ",
      call: (client) => client["ReservationInvoice.state"]({ orderId }),
    });
    expect(stateRun.sessionReads).toBe(1);
    expect(
      stateRun.database.statements.some(({ sql }) => sql.includes('"review"'))
    ).toBe(true);
    expect(stateRun.result, stateRun.log.lines.join("\n")).toEqual(
      Result.succeed("create")
    );
    expect(stateRun.database.statements.length).toBeGreaterThan(0);
    expect(
      stateRun.log.lines.filter((line) => line.includes('"severity":"ERROR"'))
    ).toEqual([]);

    const wrongLocale = await runInvoiceRpc({
      host,
      cookie,
      locale: "en-US",
      call: (client) => client["ReservationInvoice.state"]({ orderId }),
    });
    expect(wrongLocale.result).toEqual(Result.succeed("unavailable"));
    expect(wrongLocale.database.statements).toEqual([]);

    const missingCookie = await runInvoiceRpc({
      host,
      locale: "cs-CZ",
      call: (client) => client["ReservationInvoice.state"]({ orderId }),
    });
    expect(missingCookie.result).toEqual(Result.succeed("unavailable"));
    expect(missingCookie.database.statements).toEqual([]);

    let builds = 0;
    const seen: unknown[] = [];
    const perCallManagement = Layer.effect(
      ReservationInvoiceService,
      Effect.sync(() => {
        builds += 1;
        return {
          planRestoredInvoice: () => Effect.die("unused"),
          issueRestoredInvoice: () => Effect.die("unused"),
          issueAfterFulfillment: () => Effect.die("unused"),
          getPostOrderState: () => Effect.die("unused"),
          resendPostOrderInvoice: (access) =>
            Effect.sync(() => {
              seen.push({ operation: "resend", access });
            }),
          createPostOrderInvoice: (input) =>
            Effect.sync(() => {
              seen.push({ operation: "create", input });
              return { status: "created" as const, delivered: true };
            }),
        };
      })
    );

    expect(
      await manage(
        perCallManagement,
        { operation: "resend", orderId },
        capturedCloudLog(),
        host,
        cookie
      )
    ).toEqual(Result.succeed({ status: "resent" }));
    expect(
      await manage(
        perCallManagement,
        { operation: "create", orderId, address },
        capturedCloudLog(),
        host,
        cookie
      )
    ).toEqual(Result.succeed({ status: "created", delivered: true }));
    expect(builds).toBe(2);
    expect(seen).toHaveLength(2);
  });

  test("valid installed preview API refuses ambient secrets when explicit host config omits them", async () => {
    const cookie = await signedBookingCookieHeader("cs-CZ");
    const runtime = runtimeFor(1882, "api");
    const hostWithoutBookingSecret = Layer.merge(
      previewExternalProviders({
        binding: bindingFor(runtime),
        role: "api",
        checkoutPayment: "mock",
      }),
      configured(runtimeSettingsFor(runtime))
    );
    const hostWithoutSnapshotKey = Layer.merge(
      previewExternalProviders({
        binding: bindingFor(runtime),
        role: "api",
        checkoutPayment: "mock",
      }),
      configured({
        ...runtimeSettingsFor(runtime),
        RESERVATION_ACCESS_TOKEN_SECRET: bookingSecret,
      })
    );

    await withAmbientEnv(bookingConfigSettings, async () => {
      const noCookieSecretRun = await runInvoiceRpc({
        host: hostWithoutBookingSecret,
        cookie,
        call: (client) => client["ReservationInvoice.state"]({ orderId }),
      });
      expect(noCookieSecretRun.result).toEqual(Result.succeed("unavailable"));
      expect(noCookieSecretRun.database.statements).toEqual([]);

      const noSnapshotKeyRun = await runInvoiceRpc({
        host: hostWithoutSnapshotKey,
        cookie,
        call: (client) => client["ReservationInvoice.state"]({ orderId }),
      });
      expect(noSnapshotKeyRun.result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ReservationInvoiceUnavailable" },
      });
      expect(
        noSnapshotKeyRun.log.lines.filter((line) =>
          line.includes('"severity":"ERROR"')
        )
      ).toHaveLength(1);
      expectNothingPersonal(noSnapshotKeyRun.log.lines);
    });
  });

  test("real ReservationInvoice.manage fails closed when valid installed preview omits dotypos even with ambient DOTYPOS credentials", async () => {
    const cookie = await signedBookingCookieHeader("cs-CZ");
    const host = validInstalledApiHost(1883, ambientDotyposSettings);

    await withAmbientEnv(ambientDotyposSettings, async () => {
      const manageRun = await runInvoiceRpc({
        host,
        cookie,
        call: (client) =>
          client["ReservationInvoice.manage"]({
            operation: "resend",
            orderId,
          }),
      });
      expect(manageRun.result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ReservationInvoiceUnavailable" },
      });
      expect(manageRun.database.statements).toEqual([]);
      expect(manageRun.log.lines).toHaveLength(1);
      expect(manageRun.log.lines[0]).toContain('"severity":"ERROR"');
      expectNothingPersonal(manageRun.log.lines);
    });
  });

  test("preserves ordinary non-installed ReservationInvoice.state reads and signed cookie checks", async () => {
    const cookie = await signedBookingCookieHeader("cs-CZ");
    const ordinaryHost = configured(bookingConfigSettings);

    const stateRun = await runInvoiceRpc({
      host: ordinaryHost,
      cookie,
      locale: "cs-CZ",
      call: (client) => client["ReservationInvoice.state"]({ orderId }),
    });
    expect(stateRun.result, stateRun.log.lines.join("\n")).toEqual(
      Result.succeed("create")
    );
    expect(stateRun.database.statements.length).toBeGreaterThan(0);
    expect(
      stateRun.log.lines.filter((line) => line.includes('"severity":"ERROR"'))
    ).toEqual([]);

    const wrongLocale = await runInvoiceRpc({
      host: ordinaryHost,
      cookie,
      locale: "en-US",
      call: (client) => client["ReservationInvoice.state"]({ orderId }),
    });
    expect(wrongLocale.result).toEqual(Result.succeed("unavailable"));
    expect(wrongLocale.database.statements).toEqual([]);
  });
});
