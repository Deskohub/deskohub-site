import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import {
  DotyposBranchIdSchema,
  DotyposCloudIdSchema,
  DotyposCustomerIdSchema,
  DotyposReservationIdSchema,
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
import { testEmailAddress } from "@deskohub/test-email";
import { SeatingMapReleaseGate } from "@deskohub/workspace-backend/features/reservation/backend/seating-map-release-gate";
import {
  ServerAnalytics,
  type ServerEvent,
} from "@deskohub/workspace-backend/shared/backend/analytics/server-analytics.service";
import { WorkspaceServerAnalyticsLayer } from "@deskohub/workspace-backend/shared/backend/analytics/workspace-server-analytics";
import {
  WorkspaceEmailOverDatabase,
  workspaceDefaultFromAddress,
} from "@deskohub/workspace-backend/shared/backend/config/email.config";
import { WorkspaceIgloohomeLayer } from "@deskohub/workspace-backend/shared/backend/config/igloohome.config";
import { consumePaidFulfillmentMessage } from "@deskohub/workspace-backend/workers/paid-fulfillment-triggers";
import { WorkerReservationFulfillmentOverServices } from "@deskohub/workspace-backend/workers/reservation-fulfillment-live";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { eq } from "drizzle-orm";
import { ConfigProvider, Effect, Layer, Logger, Option, Schema } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import {
  accountAnalyticsConsentDecisions,
  reservationAccessGrants,
  reservationAccessPins,
  workspaceReservations,
} from "@/db/schema";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  readReservationOrderMirror,
  type WorkspacePostgresSuiteDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";

const decodePin = Schema.decodeUnknownSync(AlgoPinSchema);
const decodePinId = Schema.decodeUnknownSync(IgloohomePinIdSchema);

const targetDeviceId = IgloohomeDeviceIdSchema.make("fixture-ek1");
const syntheticPinCode = "1111111";

const localSimulationConfig = {
  WORKSPACE_DEPLOYMENT_STAGE: "preview",
  WORKSPACE_PUBLIC_ORIGIN: "https://workspace-isolated.example.test",
  CHECKOUT_PAY_STATE_KEYS: `local:${Buffer.alloc(32, 7).toString("base64url")}`,
  RESERVATION_ACCESS_TOKEN_SECRET: "s".repeat(32),
  IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: targetDeviceId,
} as const;

const reservedFrom = Temporal.Instant.from("2099-06-01T08:00:00Z");
const reservedUntil = Temporal.Instant.from("2099-06-01T16:00:00Z");
const createdAt = Temporal.Instant.from("2099-05-31T10:00:00Z");

const primaryDatabase = await createWorkspacePostgresSuiteDatabase(
  "fulfillment_live_primary"
);
let secondaryDatabase: WorkspacePostgresSuiteDatabase | null = null;
if (primaryDatabase) {
  try {
    secondaryDatabase = await createWorkspacePostgresSuiteDatabase(
      "fulfillment_live_secondary"
    );
  } catch (cause) {
    await primaryDatabase.close();
    throw cause;
  }
}

afterAll(async () => {
  await Promise.all([primaryDatabase?.close(), secondaryDatabase?.close()]);
});

const hasEmailTo = (messages: readonly EmailMessage[], email: string) =>
  messages.some(
    (message) => !Array.isArray(message.to) && message.to.email === email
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

/**
 * Seeds one paid held reservation in a real PostgreSQL suite database alongside
 * host-owned scoped database, Dotypos, gate, Igloohome, analytics, and optional
 * custom email layers.
 */
const makePostgresFulfillmentHost = async (input: {
  readonly database: WorkspacePostgresSuiteDatabase;
  readonly label: string;
  readonly orderId: string;
  readonly dotyposCustomerId: string;
  readonly dotyposReservationId: string;
  readonly authorAccountId: string;
  readonly tableId?: string;
  readonly seatingMapOpen: boolean;
  readonly withAnalyticsConsent: boolean;
  readonly customEmailDeliveryId?: string;
}) => {
  const { database } = input;
  const orderId = workspaceReservationIdSchema.make(input.orderId);
  const dotyposCustomerId = DotyposCustomerIdSchema.make(
    input.dotyposCustomerId
  );
  const dotyposReservationId = DotyposReservationIdSchema.make(
    input.dotyposReservationId
  );
  const authorAccountId = customerAccountIdSchema.make(input.authorAccountId);
  const tableId = DotyposTableIdSchema.make(
    input.tableId ?? `table-${input.label}`
  );
  const branchId = DotyposBranchIdSchema.make(`branch-${input.label}`);
  const cloudId = DotyposCloudIdSchema.make(`cloud-${input.label}`);
  const customerEmail = testEmailAddress(`fulfillment-${input.label}`);

  await Effect.runPromise(
    workspaceFixtures(database.db).account(`fulfillment-${input.label}`, {
      id: authorAccountId,
      email: customerEmail,
      linkedCustomer: dotyposCustomerId,
      createdAt,
    })
  );

  if (input.withAnalyticsConsent) {
    await Effect.runPromise(
      database.db.insert(accountAnalyticsConsentDecisions).values({
        accountId: authorAccountId,
        decision: "grant",
        documentHash: "synthetic-privacy-hash",
        locale: "en-US",
        decidedAt: createdAt,
        source: "banner",
      })
    );
  }

  await Effect.runPromise(
    workspaceFixtures(database.db).reservation({
      stage: {
        reservation: "held",
        payment: "paid",
        fulfillment: "not_started",
      },
      customer: dotyposCustomerId,
      author: authorAccountId,
      at: createdAt,
      locale: "en-US",
      overrides: {
        id: orderId,
        dotyposReservationId,
        reservationCreatedAt: createdAt,
      },
    })
  );

  let acquisitions = 0;
  let releases = 0;
  const databaseLayer = Layer.effect(
    WorkspaceDatabase,
    Effect.acquireRelease(
      Effect.sync(() => {
        acquisitions += 1;
        return WorkspaceDatabase.make(database.db);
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
          pin: decodePin(syntheticPinCode),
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
  const { customEmailDeliveryId } = input;
  const customEmailLayer = customEmailDeliveryId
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
                id: EmailDeliveryIdSchema.make(customEmailDeliveryId),
                status: "sent",
                provider: "console",
                timestamp: new Date(createdAt.epochMilliseconds),
              };
            }),
          sendBatch: () => Effect.succeed([]),
        })
      )
    : undefined;

  const readReservation = async () => {
    const [row] = await Effect.runPromise(
      database.db
        .select({
          reservationState: workspaceReservations.reservationState,
          paymentState: workspaceReservations.paymentState,
          fulfillmentState: workspaceReservations.fulfillmentState,
          reservationConfirmedAt: workspaceReservations.reservationConfirmedAt,
          fulfilledAt: workspaceReservations.fulfilledAt,
          activeCustomerEmailDeliveryId:
            workspaceReservations.activeCustomerEmailDeliveryId,
          activeCustomerEmailDeliveryLocale:
            workspaceReservations.activeCustomerEmailDeliveryLocale,
          updatedAt: workspaceReservations.updatedAt,
        })
        .from(workspaceReservations)
        .where(eq(workspaceReservations.id, orderId))
    );
    return row;
  };

  const readAccessGrant = async () => {
    const [row] = await Effect.runPromise(
      database.db
        .select({
          id: reservationAccessGrants.id,
          deviceId: reservationAccessGrants.deviceId,
          state: reservationAccessGrants.state,
          providerCredentialId: reservationAccessGrants.providerCredentialId,
          accessName: reservationAccessGrants.accessName,
          accessStartsAt: reservationAccessGrants.accessStartsAt,
          accessEndsAt: reservationAccessGrants.accessEndsAt,
          issuedAt: reservationAccessGrants.issuedAt,
        })
        .from(reservationAccessGrants)
        .where(eq(reservationAccessGrants.workspaceReservationId, orderId))
    );
    return row;
  };

  const readAccessPins = async () => {
    const rows = await Effect.runPromise(
      database.db
        .select({ pin: reservationAccessPins })
        .from(reservationAccessPins)
        .innerJoin(
          reservationAccessGrants,
          eq(reservationAccessGrants.id, reservationAccessPins.grantId)
        )
        .where(eq(reservationAccessGrants.workspaceReservationId, orderId))
        .orderBy(reservationAccessPins.issuedAt, reservationAccessPins.id)
    );
    // Compared inside the assertion so a failure never prints the PIN.
    expect(JSON.stringify(rows).includes(syntheticPinCode)).toBe(false);
    return rows.map(({ pin }) => ({
      grantId: pin.grantId,
      deviceId: pin.deviceId,
      providerCredentialId: pin.providerCredentialId,
      accessName: pin.accessName,
      validFrom: pin.validFrom.toString(),
      validUntil: pin.validUntil.toString(),
      retiredAt: pin.retiredAt,
      retirementReason: pin.retirementReason,
    }));
  };

  const readOrderMirror = () =>
    readReservationOrderMirror(database.pool, orderId);

  return {
    orderId,
    dotyposReservationId,
    authorAccountId,
    customerEmail,
    databaseLayer,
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
    readReservation,
    readAccessGrant,
    readAccessPins,
    readOrderMirror,
  };
};

type PostgresFulfillmentHost = Awaited<
  ReturnType<typeof makePostgresFulfillmentHost>
>;

const triggerLayer = (host: PostgresFulfillmentHost) =>
  WorkerReservationFulfillmentOverServices.pipe(
    Layer.provide(
      Layer.fresh(host.customEmailLayer ?? WorkspaceEmailOverDatabase)
    ),
    Layer.provide(
      Layer.mergeAll(
        host.databaseLayer,
        host.dotypos.layer,
        host.seatingMapReleaseGate,
        host.igloohome,
        host.serverAnalytics
      )
    )
  );

const expectFulfilled = async (
  host: PostgresFulfillmentHost,
  issuer: "fixture" | `synthetic-${string}`,
  expectedDeliveryId?: string
) => {
  expect(host.getAcquisitions()).toBe(1);
  expect(host.getReleases()).toBe(1);
  expect(host.getSeatingMapReads()).toBeGreaterThan(0);

  const confirmed = await Effect.runPromise(
    host.dotypos.service.getReservation(host.dotyposReservationId)
  );
  expect(Option.isSome(confirmed) && confirmed.value.reservation.status).toBe(
    "CONFIRMED"
  );

  const reservation = requireValue(
    await host.readReservation(),
    "fulfilled reservation"
  );
  expect(reservation.reservationState).toBe("confirmed");
  expect(reservation.reservationConfirmedAt).not.toBeNull();
  expect(reservation.paymentState).toBe("paid");
  expect(reservation.fulfillmentState).toBe("fulfilled");
  expect(reservation.fulfilledAt).not.toBeNull();
  expect(reservation.activeCustomerEmailDeliveryLocale).toBeNull();
  const deliveryId = requireValue(
    reservation.activeCustomerEmailDeliveryId,
    "customer email delivery id"
  );
  if (expectedDeliveryId) {
    expect(deliveryId).toBe(EmailDeliveryIdSchema.make(expectedDeliveryId));
  } else {
    expect(isConsoleEmailDeliveryId(deliveryId)).toBe(true);
  }

  const mirror = await host.readOrderMirror();
  expect(mirror.expected).not.toBeNull();
  expect(mirror.order).toEqual(mirror.expected);
  expect(mirror.order?.fulfillment_state).toBe("fulfilled");

  const grant = requireValue(
    await host.readAccessGrant(),
    "reservation access grant"
  );
  const accessName = requireValue(grant.accessName, "grant access name");
  expect(host.igloohomeRequests).toEqual(
    issuer === "fixture" ? [] : [accessName]
  );
  const providerCredentialId = decodePinId(`${issuer}-${accessName}`);
  expect(grant.state).toBe("issued");
  expect(grant.deviceId).toBe(targetDeviceId);
  expect(grant.providerCredentialId).toBe(providerCredentialId);
  expect(grant.accessStartsAt.equals(reservedFrom)).toBe(true);
  expect(grant.accessEndsAt.equals(reservedUntil)).toBe(true);
  expect(grant.issuedAt).not.toBeNull();
  expect(await host.readAccessPins()).toEqual([
    {
      grantId: grant.id,
      deviceId: targetDeviceId,
      providerCredentialId,
      accessName,
      validFrom: reservedFrom.toString(),
      validUntil: reservedUntil.toString(),
      retiredAt: null,
      retirementReason: null,
    },
  ]);
};

describe.skipIf(!primaryDatabase || !secondaryDatabase)(
  "WorkerReservationFulfillmentOverServices over PostgreSQL",
  () => {
    if (!primaryDatabase || !secondaryDatabase) return;

    test("fulfills a paid booking using the host database, consent and local providers", async () => {
      const host = await makePostgresFulfillmentHost({
        database: primaryDatabase,
        label: "isolated",
        orderId: "019c1000-0000-7000-8000-000000000001",
        dotyposCustomerId: "synthetic-customer-1",
        dotyposReservationId: "synthetic-reservation-1",
        authorAccountId: "synthetic-author-1",
        seatingMapOpen: true,
        withAnalyticsConsent: true,
      });

      const outcome = await runWithConfig(
        localSimulationConfig,
        consumePaidFulfillmentMessage(triggerLayer(host))({
          orderId: host.orderId,
        })
      );
      expect(outcome).toBe("fulfillment_settled");

      await expectFulfilled(host, "synthetic-isolated");

      // CheckoutAnalytics read the supplied database's consent ledger and captured both lifecycle events.
      expect(host.analyticsEvents.map(({ name }) => name)).toEqual([
        "reservation completed",
        "reservation fulfilled",
      ]);
      expect(host.analyticsEvents.map(({ subject }) => subject)).toEqual([
        {
          kind: "account",
          accountId: host.authorAccountId,
          occurrenceId: host.orderId,
        },
        {
          kind: "account",
          accountId: host.authorAccountId,
          occurrenceId: host.orderId,
        },
      ]);
    });

    test("the preview adapters use fixture Igloohome, noop analytics and Console email", async () => {
      const host = await makePostgresFulfillmentHost({
        database: primaryDatabase,
        label: "minimal",
        orderId: "019c1000-0000-7000-8000-000000000002",
        dotyposCustomerId: "synthetic-customer-2",
        dotyposReservationId: "synthetic-reservation-2",
        authorAccountId: "synthetic-author-2",
        seatingMapOpen: false,
        withAnalyticsConsent: false,
      });

      const triggers = triggerLayer({
        ...host,
        igloohome: WorkspaceIgloohomeLayer,
        serverAnalytics: WorkspaceServerAnalyticsLayer,
      });
      const outcome = await runWithConfig(
        localSimulationConfig,
        consumePaidFulfillmentMessage(triggers)({ orderId: host.orderId })
      );
      expect(outcome).toBe("fulfillment_settled");

      await expectFulfilled(host, "fixture");
    });

    test("workers sharing a memo map fulfill the same order ID in their own databases", async () => {
      // Reuse identical identifiers on the two databases so any leaked
      // database client, repository, or analytics cache across hosts shows up.
      const sharedIds = {
        orderId: "019c1000-0000-7000-8000-000000000010",
        dotyposCustomerId: "synthetic-customer-shared",
        dotyposReservationId: "synthetic-reservation-shared",
        authorAccountId: "synthetic-author-shared",
        tableId: "table-shared",
      } as const;

      const hostA = await makePostgresFulfillmentHost({
        database: primaryDatabase,
        label: "alpha",
        ...sharedIds,
        seatingMapOpen: true,
        withAnalyticsConsent: true,
        customEmailDeliveryId: "console-alpha-delivery",
      });
      const hostB = await makePostgresFulfillmentHost({
        database: secondaryDatabase,
        label: "beta",
        ...sharedIds,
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

            // Run A first; B's database, mirror, access records, Dotypos, gate, Igloohome, email and analytics remain untouched.
            const outcomeA = yield* consumePaidFulfillmentMessage(
              Layer.succeedContext(contextA)
            )({ orderId: hostA.orderId });
            expect(outcomeA).toBe("fulfillment_settled");

            const reservationAAfterA = yield* Effect.promise(() =>
              hostA.readReservation()
            );
            const reservationBAfterA = yield* Effect.promise(() =>
              hostB.readReservation()
            );
            expect(reservationAAfterA?.fulfillmentState).toBe("fulfilled");
            expect(reservationAAfterA?.activeCustomerEmailDeliveryId).toBe(
              EmailDeliveryIdSchema.make("console-alpha-delivery")
            );
            expect(reservationBAfterA?.reservationState).toBe("held");
            expect(reservationBAfterA?.fulfillmentState).toBe("not_started");
            expect(reservationBAfterA?.fulfilledAt).toBeNull();
            expect(
              reservationBAfterA?.activeCustomerEmailDeliveryId
            ).toBeNull();

            const mirrorBAfterA = yield* Effect.promise(() =>
              hostB.readOrderMirror()
            );
            expect(mirrorBAfterA.order?.fulfillment_state).toBe("not_started");
            expect(
              yield* Effect.promise(() => hostB.readAccessGrant())
            ).toBeUndefined();
            expect(yield* Effect.promise(() => hostB.readAccessPins())).toEqual(
              []
            );
            expect(hostB.getSeatingMapReads()).toBe(0);
            expect(hostB.igloohomeRequests).toEqual([]);
            expect(hostB.sentEmails).toEqual([]);
            expect(hostB.analyticsEvents).toEqual([]);
            const betaBefore = yield* hostB.dotypos.service.getReservation(
              hostB.dotyposReservationId
            );
            expect(
              Option.isSome(betaBefore) && betaBefore.value.reservation.status
            ).toBe("NEW");

            const grantAAfterA = yield* Effect.promise(() =>
              hostA.readAccessGrant()
            );
            const pinsAAfterA = yield* Effect.promise(() =>
              hostA.readAccessPins()
            );
            const emailsAfterA = hostA.sentEmails.length;
            const analyticsAfterA = hostA.analyticsEvents.length;
            const igloohomeAfterA = hostA.igloohomeRequests.length;
            const seatingReadsAfterA = hostA.getSeatingMapReads();

            // Run B next; A's database rows, access records, providers, emails and events remain unchanged.
            const outcomeB = yield* consumePaidFulfillmentMessage(
              Layer.succeedContext(contextB)
            )({ orderId: hostB.orderId });
            expect(outcomeB).toBe("fulfillment_settled");

            const reservationAAfterB = yield* Effect.promise(() =>
              hostA.readReservation()
            );
            const reservationBAfterB = yield* Effect.promise(() =>
              hostB.readReservation()
            );
            expect(reservationBAfterB?.reservationState).toBe("confirmed");
            expect(reservationBAfterB?.fulfillmentState).toBe("fulfilled");
            expect(reservationBAfterB?.activeCustomerEmailDeliveryId).toBe(
              EmailDeliveryIdSchema.make("console-beta-delivery")
            );
            expect(reservationAAfterB?.activeCustomerEmailDeliveryId).toBe(
              EmailDeliveryIdSchema.make("console-alpha-delivery")
            );
            expect(
              reservationAAfterA &&
                reservationAAfterB?.updatedAt.equals(
                  reservationAAfterA.updatedAt
                )
            ).toBe(true);
            expect(
              yield* Effect.promise(() => hostA.readAccessGrant())
            ).toEqual(grantAAfterA);
            expect(yield* Effect.promise(() => hostA.readAccessPins())).toEqual(
              pinsAAfterA
            );
            expect(hostA.sentEmails).toHaveLength(emailsAfterA);
            expect(hostA.analyticsEvents).toHaveLength(analyticsAfterA);
            expect(hostA.igloohomeRequests).toHaveLength(igloohomeAfterA);
            expect(hostA.getSeatingMapReads()).toBe(seatingReadsAfterA);
          })
        )
      );

      await expectFulfilled(hostA, "synthetic-alpha", "console-alpha-delivery");
      await expectFulfilled(hostB, "synthetic-beta", "console-beta-delivery");

      expect(hostA.analyticsEvents.map(({ subject }) => subject.kind)).toEqual([
        "account",
        "account",
      ]);
      expect(hostB.analyticsEvents.map(({ subject }) => subject.kind)).toEqual([
        "record",
        "record",
      ]);
      expect(hasEmailTo(hostA.sentEmails, hostA.customerEmail)).toBe(true);
      expect(hasEmailTo(hostA.sentEmails, hostB.customerEmail)).toBe(false);
      expect(hasEmailTo(hostB.sentEmails, hostB.customerEmail)).toBe(true);
      expect(hasEmailTo(hostB.sentEmails, hostA.customerEmail)).toBe(false);
    });

    test("uses the host mailer even with external email settings present", async () => {
      const host = await makePostgresFulfillmentHost({
        database: primaryDatabase,
        label: "custom-email",
        orderId: "019c1000-0000-7000-8000-000000000030",
        dotyposCustomerId: "synthetic-customer-email",
        dotyposReservationId: "synthetic-reservation-email",
        authorAccountId: "synthetic-author-email",
        seatingMapOpen: false,
        withAnalyticsConsent: false,
        customEmailDeliveryId: "console-custom-email-delivery",
      });

      const outcome = await runWithConfig(
        {
          ...localSimulationConfig,
          EMAIL_API_KEY: "re_synthetic_unused",
          POSTHOG_EMAIL_SECRET_KEY: "phx_synthetic_unused",
          POSTHOG_API_HOST: "https://posthog.invalid",
        },
        consumePaidFulfillmentMessage(triggerLayer(host))({
          orderId: host.orderId,
        })
      );
      expect(outcome).toBe("fulfillment_settled");

      await expectFulfilled(
        host,
        "synthetic-custom-email",
        "console-custom-email-delivery"
      );
      expect(host.sentEmails.length).toBeGreaterThan(0);
      expect(hasEmailTo(host.sentEmails, host.customerEmail)).toBe(true);
    });
  }
);
