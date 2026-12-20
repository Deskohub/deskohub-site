import { expect, test } from "bun:test";
import {
  DotyposBranchIdSchema,
  DotyposCloudIdSchema,
  DotyposCustomerIdSchema,
  DotyposReservationIdSchema,
  type DotyposService,
  DotyposTableIdSchema,
} from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import {
  EmailConfigTag,
  EmailDeliveryIdSchema,
  type EmailMessage,
  EmailServiceTag,
  isConsoleEmailDeliveryId,
} from "@deskohub/email";
import {
  AlgoPinSchema,
  IgloohomeDeviceIdSchema,
  IgloohomePinIdSchema,
  IgloohomeService,
} from "@deskohub/igloohome";
import { NexiCorrelationIdSchema } from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import {
  checkoutAttemptKeySchema,
  checkoutSessionKeySchema,
} from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { reservationAccessGrantIdSchema } from "@deskohub/workspace-domain/features/reservation-access/reservation-access";
import {
  ConfigProvider,
  Context,
  Effect,
  Exit,
  Layer,
  Logger,
  Option,
  Predicate,
  Schema,
} from "effect";
import { WorkspaceDatabase } from "../db/database.service";
import { workspaceDatabaseLayer } from "../db/database-provider";
import {
  makeRecordingWorkspaceDatabase,
  rowValues,
} from "../db/recording-database.test-utils";
import { reservationAccessGrants, workspaceReservations } from "../db/schema";
import { FulfillmentLedger } from "../features/checkout/backend/fulfillment/fulfillment-ledger.repository";
import { ReservationFulfillment } from "../features/checkout/backend/fulfillment/reservation-fulfillment.service";
import { SeatingMapReleaseGate } from "../features/reservation/backend/seating-map-release-gate";
import {
  ServerAnalytics,
  type ServerEvent,
} from "../shared/backend/analytics/server-analytics.service";
import { WorkspaceServerAnalyticsLayer } from "../shared/backend/analytics/workspace-server-analytics";
import {
  WorkspaceEmailOverDatabase,
  workspaceDefaultFromAddress,
} from "../shared/backend/config/email.config";
import { WorkspaceIgloohomeLayer } from "../shared/backend/config/igloohome.config";
import {
  consumePaidFulfillmentMessage,
  WorkerPaidFulfillmentTriggerLive,
} from "./paid-fulfillment-triggers";
import {
  WorkerReservationFulfillmentLive,
  WorkerReservationFulfillmentOverServices,
} from "./reservation-fulfillment-live";

const decodePin = Schema.decodeUnknownSync(AlgoPinSchema);
const decodePinId = Schema.decodeUnknownSync(IgloohomePinIdSchema);

const localSimulationConfig = {
  WORKSPACE_DEPLOYMENT_STAGE: "preview",
  WORKSPACE_PUBLIC_ORIGIN: "https://workspace-isolated.example.test",
  CHECKOUT_PAY_STATE_KEYS: `local:${Buffer.alloc(32, 7).toString("base64url")}`,
  RESERVATION_ACCESS_TOKEN_SECRET: "s".repeat(32),
  IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: "fixture-ek1",
} as const;

const productionPlaceholderConfig = {
  WORKSPACE_DEPLOYMENT_STAGE: "production",
  CHECKOUT_PAY_STATE_KEYS: `test:${Buffer.alloc(32, 1).toString("base64url")}`,
  IGLOOHOME_API_URL: "https://igloohome.example.test",
  IGLOOHOME_AUTH_URL: "https://auth.igloohome.example.test",
  IGLOOHOME_CLIENT_ID: "client",
  IGLOOHOME_CLIENT_SECRET: "secret",
  IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: "device",
  DATABASE_URL: "postgres://user:pass@127.0.0.1:1/db",
  DOTYPOS_API_URL: "https://dotypos.example.test",
  DOTYPOS_BRANCH_ID: "branch",
  DOTYPOS_CLIENT_ID: "client",
  DOTYPOS_CLIENT_SECRET: "secret",
  DOTYPOS_CLOUD_ID: "cloud",
  DOTYPOS_EMPLOYEE_ID: "employee",
  DOTYPOS_REFRESH_TOKEN: "token",
} as const;

const reservedFrom = Temporal.Instant.from("2099-06-01T08:00:00Z");
const reservedUntil = Temporal.Instant.from("2099-06-01T16:00:00Z");
const createdAt = Temporal.Instant.from("2099-05-31T10:00:00Z");

/**
 * In-memory recording database fixture for one paid synthetic reservation,
 * backed by the real Workspace Drizzle client with no Postgres connection.
 */
const makeSyntheticFulfillmentHost = async (input: {
  readonly label: string;
  readonly orderId: string;
  readonly dotyposCustomerId: string;
  readonly dotyposReservationId: string;
  readonly authorAccountId: string;
  readonly grantId: string;
  readonly seatingMapOpen: boolean;
  readonly withAnalyticsConsent: boolean;
  readonly customEmailDeliveryId?: string;
}) => {
  const orderId = workspaceReservationIdSchema.make(input.orderId);
  const dotyposCustomerId = DotyposCustomerIdSchema.make(
    input.dotyposCustomerId
  );
  const dotyposReservationId = DotyposReservationIdSchema.make(
    input.dotyposReservationId
  );
  const authorAccountId = customerAccountIdSchema.make(input.authorAccountId);
  const grantId = reservationAccessGrantIdSchema.make(input.grantId);
  const tableId = DotyposTableIdSchema.make(`table-${input.label}`);
  const branchId = DotyposBranchIdSchema.make(`branch-${input.label}`);
  const cloudId = DotyposCloudIdSchema.make(`cloud-${input.label}`);
  const customerEmail = testEmailAddress(`fulfillment-${input.label}`);

  let reservationRow: typeof workspaceReservations.$inferSelect = {
    id: orderId,
    passId: null,
    serviceDate: null,
    passDayTableId: null,
    passDayHoldRequestedAt: null,
    passDayHoldGeneration: null,
    checkoutSessionKey: checkoutSessionKeySchema.make(`session-${input.label}`),
    checkoutAttemptKey: checkoutAttemptKeySchema.make(`attempt-${input.label}`),
    correlationId: NexiCorrelationIdSchema.make(`corr-${input.label}`),
    dotyposCustomerId,
    authorAccountId,
    agentClientId: null,
    agentSelectionKey: null,
    reservationPurpose: null,
    dotyposReservationId,
    reservationState: "held",
    paymentState: "paid",
    fulfillmentState: "not_started",
    activePaymentAttemptId: null,
    activeCustomerEmailDeliveryId: null,
    activeCustomerEmailDeliveryLocale: null,
    activeCustomerEmailDeliveryOpenSpaceTables: null,
    accessDeliveryRefreshAt: null,
    accessDeliveryRefreshAfterAccepted: false,
    reservationDetails: { kind: "cowork", entryTier: "basic", coffee: false },
    officeContactAttends: null,
    locale: "en-US",
    paymentReturnTarget: null,
    reservationHoldExpiresAt: null,
    reservationHoldExpiredAt: null,
    reservationCreatedAt: createdAt,
    reservationConfirmedAt: null,
    reservationCancelledAt: null,
    cancellationCause: null,
    cancellationEmailSentAt: null,
    paidAt: createdAt,
    fulfilledAt: null,
    fulfillmentFailedAt: null,
    failureCode: null,
    fulfillmentFailureCode: null,
    createdAt,
    updatedAt: createdAt,
  };

  let grantCreated = false;
  const pendingGrantRow = () => {
    const full = rowValues(reservationAccessGrants, {
      id: grantId,
      workspaceReservationId: orderId,
      provider: "igloohome",
      credentialType: "algopin_hourly",
      deviceId: IgloohomeDeviceIdSchema.make("fixture-ek1"),
      state: "pending",
      providerCredentialId: null,
      accessCode: null,
      accessName: null,
      scheduledAccessStartsAt: reservedFrom,
      accessStartsAt: reservedFrom,
      accessEndsAt: reservedUntil,
      provisioningStartedAt: null,
      issuedAt: null,
      failedAt: null,
      failureCode: null,
      createdAt,
      updatedAt: createdAt,
    });
    // `reservationAccessGrantSelection` omits the encrypted `accessCode` column.
    return [...full.slice(0, 7), ...full.slice(8)];
  };

  const recordingDb = await makeRecordingWorkspaceDatabase((sql) => {
    if (sql.includes('"workspace_reservations"')) {
      if (sql.startsWith("update")) {
        const setClause = sql.split(" where ")[0] ?? sql;
        if (
          setClause.includes('"fulfillment_state" = $1') &&
          !setClause.includes('"fulfilled_at"')
        ) {
          reservationRow = {
            ...reservationRow,
            fulfillmentState: "processing",
          };
          return [rowValues(workspaceReservations, reservationRow)];
        }
        if (setClause.includes('"reservation_state" = $1')) {
          reservationRow = {
            ...reservationRow,
            reservationState: "confirmed",
            reservationConfirmedAt: createdAt,
          };
          return [[orderId]];
        }
        if (
          setClause.includes('"active_customer_email_delivery_locale" = $1')
        ) {
          reservationRow = {
            ...reservationRow,
            activeCustomerEmailDeliveryLocale: "en-US",
          };
          return [["en-US"]];
        }
        if (
          setClause.includes(
            '"active_customer_email_delivery_open_space_tables" = coalesce'
          )
        ) {
          reservationRow = {
            ...reservationRow,
            activeCustomerEmailDeliveryOpenSpaceTables: `Open Space ${input.label}`,
          };
          return [[`Open Space ${input.label}`]];
        }
        if (setClause.includes('"fulfilled_at"')) {
          reservationRow = {
            ...reservationRow,
            fulfillmentState: "fulfilled",
            fulfilledAt: createdAt,
          };
          return [[orderId]];
        }
        return [[orderId]];
      }
      if (sql.includes('"late_payment_recoveries"')) {
        return [
          [
            reservationRow.paymentState,
            reservationRow.reservationState,
            reservationRow.fulfillmentState,
            null,
          ],
        ];
      }
      if (sql.includes('select "id" from "workspace_reservations"')) {
        return [[orderId]];
      }
      return [rowValues(workspaceReservations, reservationRow)];
    }

    if (sql.includes('"reservation_access_grants"')) {
      if (sql.startsWith("insert")) {
        grantCreated = true;
        return [[grantId]];
      }
      if (sql.startsWith("update")) {
        return [[grantId]];
      }
      if (sql.includes('select "id" from "reservation_access_grants"')) {
        return grantCreated ? [[grantId]] : [];
      }
      return grantCreated ? [pendingGrantRow()] : [];
    }

    if (sql.includes('"account_analytics_consent_decisions"')) {
      if (!input.withAnalyticsConsent) return [];
      return [
        [
          "grant",
          "synthetic-privacy-hash",
          "en-US",
          createdAt.toString(),
          "banner",
        ],
      ];
    }

    return [];
  });

  let acquisitions = 0;
  let releases = 0;
  const database = Layer.effect(
    WorkspaceDatabase,
    Effect.acquireRelease(
      Effect.sync(() => {
        acquisitions += 1;
        return WorkspaceDatabase.make(recordingDb.db);
      }),
      () =>
        Effect.sync(() => {
          releases += 1;
        })
    )
  );

  const dotypos = makeInMemoryDotypos({
    customers: [
      {
        id: dotyposCustomerId,
        _cloudId: cloudId,
        firstName: "Synthetic",
        lastName: input.label,
        email: customerEmail,
        points: null,
        flags: "0",
        display: true,
        deleted: false,
      },
    ],
    reservations: [
      {
        id: dotyposReservationId,
        _branchId: branchId,
        _cloudId: cloudId,
        _customerId: dotyposCustomerId,
        _tableId: tableId,
        startDate: reservedFrom.toString(),
        endDate: reservedUntil.toString(),
        seats: "1",
        status: "NEW",
      },
    ],
    tables: [
      {
        id: tableId,
        _cloudId: cloudId,
        name: `Open Space ${input.label}`,
        seats: "8",
        display: true,
        enabled: true,
      },
    ],
  });

  let seatingMapReads = 0;
  const seatingMapReleaseGate = Layer.succeed(SeatingMapReleaseGate, {
    isOpen: Effect.sync(() => {
      seatingMapReads += 1;
      return input.seatingMapOpen;
    }),
    decision: Effect.succeed(input.seatingMapOpen),
  });

  const igloohomeRequests: string[] = [];
  const igloohome = Layer.succeed(IgloohomeService, {
    issueHourlyAlgoPin: ({ accessName }) =>
      Effect.sync(() => {
        igloohomeRequests.push(accessName);
        return {
          pin: decodePin("1111111"),
          pinId: decodePinId(`synthetic-${input.label}-${accessName}`),
        };
      }),
  });

  const analyticsEvents: ServerEvent[] = [];
  const serverAnalytics = Layer.succeed(ServerAnalytics, {
    capture: (event) =>
      Effect.sync(() => {
        analyticsEvents.push(event);
      }),
  });

  const sentEmails: EmailMessage[] = [];
  const customEmailLayer = input.customEmailDeliveryId
    ? Layer.merge(
        Layer.succeed(EmailConfigTag, {
          defaultFrom: {
            email: workspaceDefaultFromAddress,
            name: "Deskohub Workspace",
          },
        }),
        Layer.succeed(EmailServiceTag, {
          send: (message) =>
            Effect.sync(() => {
              sentEmails.push(message);
              return {
                id: EmailDeliveryIdSchema.make(
                  input.customEmailDeliveryId ?? ""
                ),
                status: "sent",
                provider: "console",
                timestamp: new Date(createdAt.epochMilliseconds),
              };
            }),
          sendBatch: () => Effect.succeed([]),
        })
      )
    : undefined;

  return {
    orderId,
    dotyposReservationId,
    authorAccountId,
    customerEmail,
    recordingDb,
    database,
    dotypos,
    seatingMapReleaseGate,
    igloohome,
    serverAnalytics,
    customEmailLayer,
    igloohomeRequests,
    analyticsEvents,
    sentEmails,
    getAcquisitions: () => acquisitions,
    getReleases: () => releases,
    getSeatingMapReads: () => seatingMapReads,
    getFulfillmentState: () => reservationRow.fulfillmentState,
    getReservationState: () => reservationRow.reservationState,
  };
};

// All provider choices stay with the host. There is no default database,
// external provider, release gate or mail delivery in the reusable layer.
type FulfillmentHostServices =
  | WorkspaceDatabase
  | DotyposService
  | SeatingMapReleaseGate
  | IgloohomeService
  | ServerAnalytics
  | EmailConfigTag
  | EmailServiceTag;
const needsHost: [FulfillmentHostServices] extends [
  Layer.Services<typeof WorkerReservationFulfillmentOverServices>,
]
  ? true
  : false = true;

type SyntheticFulfillmentHost = Awaited<
  ReturnType<typeof makeSyntheticFulfillmentHost>
>;

const triggerLayer = (host: SyntheticFulfillmentHost) =>
  WorkerReservationFulfillmentOverServices.pipe(
    Layer.provide(
      Layer.fresh(host.customEmailLayer ?? WorkspaceEmailOverDatabase)
    ),
    Layer.provide(
      Layer.mergeAll(
        host.database,
        host.dotypos.layer,
        host.seatingMapReleaseGate,
        host.igloohome,
        host.serverAnalytics
      )
    )
  );

const runWithConfig = <A, E>(
  config: Record<string, string>,
  effect: Effect.Effect<A, E>
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        Layer.merge(
          Logger.layer([]),
          ConfigProvider.layer(ConfigProvider.fromEnvRecord(config))
        )
      )
    )
  );

test("runs real paid fulfillment via consumePaidFulfillmentMessage over a host-owned scoped database and local providers without global settings", async () => {
  const host = await makeSyntheticFulfillmentHost({
    label: "isolated",
    orderId: "019c1000-0000-7000-8000-000000000001",
    dotyposCustomerId: "synthetic-customer-1",
    dotyposReservationId: "synthetic-reservation-1",
    authorAccountId: "synthetic-author-1",
    grantId: "019c1000-0000-7000-8000-000000000101",
    seatingMapOpen: true,
    withAnalyticsConsent: true,
  });

  expect(needsHost).toBe(true);
  const triggers = triggerLayer(host);
  await runWithConfig(
    localSimulationConfig,
    consumePaidFulfillmentMessage(triggers)({ orderId: host.orderId })
  );

  // Scoped host database was acquired once, shared with FulfillmentLedger.Default, and released once.
  expect(host.getAcquisitions()).toBe(1);
  expect(host.getReleases()).toBe(1);
  expect(host.recordingDb.statements.length).toBeGreaterThan(0);

  // In-memory Dotypos reservation transitioned from NEW to CONFIRMED.
  const confirmed = await Effect.runPromise(
    host.dotypos.service.getReservation(host.dotyposReservationId)
  );
  expect(Option.isSome(confirmed)).toBe(true);
  if (Option.isSome(confirmed)) {
    expect(confirmed.value.reservation.status).toBe("CONFIRMED");
  }

  // Seating-map gate, Igloohome, and analytics all ran against the supplied dependencies.
  expect(host.getSeatingMapReads()).toBeGreaterThan(0);
  expect(host.igloohomeRequests).toHaveLength(1);
  expect(host.getReservationState()).toBe("confirmed");
  expect(host.getFulfillmentState()).toBe("fulfilled");

  // Real WorkspaceEmailOverDatabase delivered to Console for the synthetic test domain.
  const markFulfilled = host.recordingDb.statements.find(
    ({ sql }) =>
      sql.startsWith("update") &&
      sql.includes('"workspace_reservations"') &&
      (sql.split(" where ")[0] ?? "").includes('"fulfilled_at"')
  );
  expect(markFulfilled).toBeDefined();
  const recordedDeliveryId = markFulfilled?.params.find(
    (param) =>
      Predicate.isString(param) &&
      param.length > 0 &&
      isConsoleEmailDeliveryId(EmailDeliveryIdSchema.make(param))
  );
  expect(recordedDeliveryId).toBeDefined();

  // CheckoutAnalytics read the supplied database's consent ledger and captured both lifecycle events.
  expect(host.analyticsEvents.map(({ name }) => name)).toEqual([
    "reservation completed",
    "reservation fulfilled",
  ]);
  expect(host.analyticsEvents.map(({ subject }) => subject.kind)).toEqual([
    "account",
    "account",
  ]);
});

test("the preview adapters use fixture Igloohome, noop analytics and Console email", async () => {
  const host = await makeSyntheticFulfillmentHost({
    label: "minimal",
    orderId: "019c1000-0000-7000-8000-000000000002",
    dotyposCustomerId: "synthetic-customer-2",
    dotyposReservationId: "synthetic-reservation-2",
    authorAccountId: "synthetic-author-2",
    grantId: "019c1000-0000-7000-8000-000000000102",
    seatingMapOpen: false,
    withAnalyticsConsent: false,
  });

  const triggers = triggerLayer({
    ...host,
    igloohome: WorkspaceIgloohomeLayer,
    serverAnalytics: WorkspaceServerAnalyticsLayer,
  });
  await runWithConfig(
    localSimulationConfig,
    consumePaidFulfillmentMessage(triggers)({ orderId: host.orderId })
  );

  expect(host.getAcquisitions()).toBe(1);
  expect(host.getReleases()).toBe(1);
  expect(host.getReservationState()).toBe("confirmed");
  expect(host.getFulfillmentState()).toBe("fulfilled");
  expect(host.getSeatingMapReads()).toBeGreaterThan(0);

  const confirmed = await Effect.runPromise(
    host.dotypos.service.getReservation(host.dotyposReservationId)
  );
  expect(Option.isSome(confirmed) && confirmed.value.reservation.status).toBe(
    "CONFIRMED"
  );
});

test("two independent graphs remain completely isolated even when built under a shared MemoMap", async () => {
  const hostA = await makeSyntheticFulfillmentHost({
    label: "alpha",
    orderId: "019c1000-0000-7000-8000-000000000010",
    dotyposCustomerId: "synthetic-customer-alpha",
    dotyposReservationId: "synthetic-reservation-alpha",
    authorAccountId: "synthetic-author-alpha",
    grantId: "019c1000-0000-7000-8000-000000000110",
    seatingMapOpen: true,
    withAnalyticsConsent: true,
    customEmailDeliveryId: "console-alpha-delivery",
  });
  const hostB = await makeSyntheticFulfillmentHost({
    label: "beta",
    orderId: "019c1000-0000-7000-8000-000000000020",
    dotyposCustomerId: "synthetic-customer-beta",
    dotyposReservationId: "synthetic-reservation-beta",
    authorAccountId: "synthetic-author-beta",
    grantId: "019c1000-0000-7000-8000-000000000120",
    seatingMapOpen: false,
    withAnalyticsConsent: false,
    customEmailDeliveryId: "console-beta-delivery",
  });

  const triggersA = triggerLayer(hostA);
  const triggersB = triggerLayer(hostB);
  await runWithConfig(
    localSimulationConfig,
    Effect.scoped(
      Effect.gen(function* () {
        const memoMap = yield* Layer.makeMemoMap;
        const scope = yield* Effect.scope;
        const contextA = yield* Layer.buildWithMemoMap(
          triggersA,
          memoMap,
          scope
        );
        const contextB = yield* Layer.buildWithMemoMap(
          triggersB,
          memoMap,
          scope
        );

        // Run A first; B's database, Dotypos, gate, Igloohome, email and analytics remain untouched.
        yield* consumePaidFulfillmentMessage(Layer.succeedContext(contextA))({
          orderId: hostA.orderId,
        });
        expect(hostA.getFulfillmentState()).toBe("fulfilled");
        expect(hostB.getFulfillmentState()).toBe("not_started");
        expect(hostB.recordingDb.statements.length).toBe(0);
        expect(hostB.igloohomeRequests).toEqual([]);
        expect(hostB.sentEmails).toEqual([]);
        expect(hostB.analyticsEvents).toEqual([]);
        const betaBefore = yield* hostB.dotypos.service.getReservation(
          hostB.dotyposReservationId
        );
        expect(
          Option.isSome(betaBefore) && betaBefore.value.reservation.status
        ).toBe("NEW");

        const statementsAfterA = hostA.recordingDb.statements.length;
        const emailsAfterA = hostA.sentEmails.length;
        const analyticsAfterA = hostA.analyticsEvents.length;

        // Run B next; A receives no additional writes, emails or events.
        yield* consumePaidFulfillmentMessage(Layer.succeedContext(contextB))({
          orderId: hostB.orderId,
        });
        expect(hostB.getFulfillmentState()).toBe("fulfilled");
        expect(hostA.recordingDb.statements).toHaveLength(statementsAfterA);
        expect(hostA.sentEmails).toHaveLength(emailsAfterA);
        expect(hostA.analyticsEvents).toHaveLength(analyticsAfterA);
      })
    )
  );

  // Each graph confirmed its own Dotypos reservation, read its own gate, and respected its own consent ledger.
  const alphaAfter = await Effect.runPromise(
    hostA.dotypos.service.getReservation(hostA.dotyposReservationId)
  );
  const betaAfter = await Effect.runPromise(
    hostB.dotypos.service.getReservation(hostB.dotyposReservationId)
  );
  expect(Option.isSome(alphaAfter) && alphaAfter.value.reservation.status).toBe(
    "CONFIRMED"
  );
  expect(Option.isSome(betaAfter) && betaAfter.value.reservation.status).toBe(
    "CONFIRMED"
  );
  expect(hostA.getSeatingMapReads()).toBeGreaterThan(0);
  expect(hostB.getSeatingMapReads()).toBeGreaterThan(0);
  expect(hostA.analyticsEvents.map(({ subject }) => subject.kind)).toEqual([
    "account",
    "account",
  ]);
  expect(hostB.analyticsEvents.map(({ subject }) => subject.kind)).toEqual([
    "record",
    "record",
  ]);
  expect(hostA.getAcquisitions()).toBe(1);
  expect(hostA.getReleases()).toBe(1);
  expect(hostB.getAcquisitions()).toBe(1);
  expect(hostB.getReleases()).toBe(1);
});

test("a supplied email layer isolates local simulation even when external email keys exist in config", async () => {
  const host = await makeSyntheticFulfillmentHost({
    label: "custom-email",
    orderId: "019c1000-0000-7000-8000-000000000030",
    dotyposCustomerId: "synthetic-customer-email",
    dotyposReservationId: "synthetic-reservation-email",
    authorAccountId: "synthetic-author-email",
    grantId: "019c1000-0000-7000-8000-000000000130",
    seatingMapOpen: false,
    withAnalyticsConsent: false,
    customEmailDeliveryId: "console-custom-email-delivery",
  });

  const triggers = triggerLayer(host);
  await runWithConfig(
    {
      ...localSimulationConfig,
      EMAIL_API_KEY: "re_synthetic_unused",
      POSTHOG_EMAIL_SECRET_KEY: "phx_synthetic_unused",
      POSTHOG_API_HOST: "https://posthog.invalid",
    },
    consumePaidFulfillmentMessage(triggers)({ orderId: host.orderId })
  );

  expect(host.getFulfillmentState()).toBe("fulfilled");
  expect(host.sentEmails.length).toBeGreaterThan(0);
  expect(
    host.sentEmails.some(
      (message) =>
        !Array.isArray(message.to) && message.to.email === host.customerEmail
    )
  ).toBe(true);
});

test("the Cloud Run trigger and its fulfillment service read the same worker database", async () => {
  const recording = await makeRecordingWorkspaceDatabase();
  const orderId = workspaceReservationIdSchema.make(
    "019c1000-0000-7000-8000-000000000022"
  );
  await runWithConfig(
    productionPlaceholderConfig,
    Effect.scoped(
      Effect.gen(function* () {
        const scope = yield* Effect.scope;
        const memo = yield* Layer.makeMemoMap;
        // Seed just this run with an empty database. A missing order stops
        // both lookups before any external provider is needed.
        yield* memo.getOrElseMemoize(workspaceDatabaseLayer, scope, () =>
          Layer.buildWithMemoMap(recording.layer, memo, scope)
        );
        const queue = yield* Layer.buildWithMemoMap(
          WorkerPaidFulfillmentTriggerLive,
          memo,
          scope
        );
        const worker = yield* Layer.buildWithMemoMap(
          WorkerReservationFulfillmentLive,
          memo,
          scope
        );
        const ledger = Context.get(queue, FulfillmentLedger);
        expect(Context.get(worker, FulfillmentLedger)).toBe(ledger);
        expect(yield* ledger.findPaidFulfillmentProgress(orderId)).toBeNull();
        expect(recording.statements).toHaveLength(1);
        yield* Context.get(worker, ReservationFulfillment).run(orderId);
        expect(recording.statements).toHaveLength(2);
        for (const statement of recording.statements) {
          expect(statement.params).toContain(orderId);
        }
      })
    )
  );
});

test("WorkerReservationFulfillmentLive builds from production provider config and fails without required settings", async () => {
  const built = await Effect.runPromiseExit(
    Effect.scoped(Layer.build(WorkerReservationFulfillmentLive)).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnvRecord(productionPlaceholderConfig)
        )
      )
    )
  );
  expect(Exit.isSuccess(built)).toBe(true);

  const { CHECKOUT_PAY_STATE_KEYS: _omittedKeys, ...withoutSealedKeys } =
    productionPlaceholderConfig;
  const missingSealedKeys = await Effect.runPromiseExit(
    Effect.scoped(Layer.build(WorkerReservationFulfillmentLive)).pipe(
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromEnvRecord(withoutSealedKeys))
      )
    )
  );
  expect(Exit.isFailure(missingSealedKeys)).toBe(true);

  const {
    IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: _omittedDevice,
    ...withoutDeviceId
  } = productionPlaceholderConfig;
  const missingDeviceId = await Effect.runPromiseExit(
    Effect.scoped(Layer.build(WorkerReservationFulfillmentLive)).pipe(
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromEnvRecord(withoutDeviceId))
      )
    )
  );
  expect(Exit.isFailure(missingDeviceId)).toBe(true);
});
