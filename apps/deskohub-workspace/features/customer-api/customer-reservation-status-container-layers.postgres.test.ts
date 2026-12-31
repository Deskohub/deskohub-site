import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  DotyposBranchIdSchema,
  DotyposCloudIdSchema,
  type DotyposCustomer,
  type DotyposCustomerId,
  DotyposCustomerIdSchema,
  DotyposReservationIdSchema,
  DotyposService,
  DotyposTableIdSchema,
} from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { GoogleCalendarServiceMock } from "@deskohub/google-calendar/backend/service.mock";
import { NexiOrderIdSchema } from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@deskohub/workspace-backend/db/postgres-advisory-lock";
import { CurrentCustomerAccount } from "@deskohub/workspace-backend/features/account/backend/current-customer-account";
import {
  type CustomerAccountSession,
  CustomerAuthentication,
} from "@deskohub/workspace-backend/features/account/backend/customer-authentication.service";
import { CustomerReservationContainerLayers } from "@deskohub/workspace-backend/features/customer-api/customer-reservation-container-layers";
import { readCustomerReservationStatus } from "@deskohub/workspace-backend/features/customer-api/customer-reservation-handlers";
import { CustomerReservationLayers } from "@deskohub/workspace-backend/features/customer-api/customer-reservation-layers";
import { ReservationAuthorizationService } from "@deskohub/workspace-backend/features/reservation/backend/reservation-authorization.service";
import { ReservationInviteeEmailKeys } from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitee-email-keys.service";
import {
  recordReservationInvitees,
  sealReservationPeople,
} from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitees.service";
import { ReviewAccounts } from "@deskohub/workspace-backend/features/review-accounts/backend/review-accounts.repository";
import { reviewSampleOrderId } from "@deskohub/workspace-backend/features/review-accounts/backend/review-sample-order-id";
import { WithdrawalService } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal.service";
import {
  CalendarResourceConfig,
  salesCalendarIdSchema,
  workspaceLimitationsCalendarIdSchema,
} from "@deskohub/workspace-backend/shared/calendar-resource-config";
import { previewExternalProviders } from "@deskohub/workspace-backend/shared/preview-external-providers";
import {
  bindingFor,
  configured,
  runtimeFor,
  runtimeSettingsFor,
} from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { InviteeEmail } from "@deskohub/workspace-domain/features/reservation-invitees/reservation-people";
import { eq } from "drizzle-orm";
import { Effect, Layer, Option } from "effect";
import {
  customerAccounts,
  paymentAttempts,
  workspaceReservations,
} from "@/db/schema";
import { testSessionProfile } from "@/features/account/backend/customer-authentication.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
  type WorkspacePostgresSuiteDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";

const keyMaterial = (seed: string) =>
  `v1:${createHash("sha256").update(seed).digest("base64url")}`;

const sessionOf = (
  account: {
    readonly accountId: CustomerAccountId;
    readonly email: string;
  },
  deletionRequested = false
): CustomerAccountSession => ({
  accountId: account.accountId,
  email: account.email,
  deletionRequested,
  ...testSessionProfile,
});

interface StatusHostSpec {
  readonly label: string;
  readonly prNumber: number;
  readonly priceMinor: number;
  readonly reservedFrom: string;
  readonly reservedUntil: string;
  readonly authorLinked?: boolean;
  readonly customerEmail?: string;
}

const makeStatusHost = async (
  database: WorkspacePostgresSuiteDatabase,
  spec: StatusHostSpec
) => {
  const { db } = database;
  const suffix = crypto.randomUUID();
  const customerId = DotyposCustomerIdSchema.make(
    `cust-${spec.label}-${suffix}`
  );
  const dotyposReservationId = DotyposReservationIdSchema.make(
    `res-${spec.label}-${suffix}`
  );
  const tableId = DotyposTableIdSchema.make(`table-${spec.label}-${suffix}`);
  const branchId = DotyposBranchIdSchema.make(`branch-${spec.label}`);
  const cloudId = DotyposCloudIdSchema.make(`cloud-${spec.label}`);
  const reservedFrom = Temporal.Instant.from(spec.reservedFrom);
  const reservedUntil = Temporal.Instant.from(spec.reservedUntil);
  const createdAt = Temporal.Instant.from("2099-05-31T10:00:00Z");

  const author = await Effect.runPromise(
    workspaceFixtures(db).account(`status-${spec.label}-author`, {
      linkedCustomer: spec.authorLinked === false ? undefined : customerId,
    })
  );

  const attemptId = paymentAttemptIdSchema.make(crypto.randomUUID());
  const reservation = await Effect.runPromise(
    workspaceFixtures(db).reservation({
      stage: {
        reservation: "confirmed",
        payment: "paid",
        fulfillment: "fulfilled",
      },
      author: author.accountId,
      customer: customerId,
      at: createdAt,
      overrides: {
        dotyposReservationId,
      },
    })
  );
  await Effect.runPromise(
    db.insert(paymentAttempts).values({
      id: attemptId,
      orderId: orderIdSchema.make(reservation.id),
      workspaceReservationId: reservation.id,
      provider: "nexi",
      providerOrderId: NexiOrderIdSchema.make(`prov-${spec.label}-${suffix}`),
      state: "paid",
      amountValue: spec.priceMinor,
      amountExponent: 2,
      currency: "CZK",
      lastProviderStatus: "AUTHORIZED",
      providerOrderCreatedAt: createdAt,
      createdAt,
      updatedAt: createdAt,
    })
  );
  await Effect.runPromise(
    db
      .update(workspaceReservations)
      .set({ activePaymentAttemptId: attemptId })
      .where(eq(workspaceReservations.id, reservation.id))
  );

  const customerMap = new Map<DotyposCustomerId, DotyposCustomer>([
    [
      customerId,
      {
        id: customerId,
        _cloudId: cloudId,
        firstName: "Synthetic",
        lastName: spec.label,
        email: spec.customerEmail ?? author.email,
        phone: "+420123456789",
        points: null,
        flags: "0",
        display: true,
        deleted: false,
      },
    ],
  ]);

  const inMemoryDotypos = makeInMemoryDotypos({
    tables: [
      {
        id: tableId,
        _cloudId: cloudId,
        name: `Open Space ${spec.label}`,
        seats: "4",
        display: true,
        enabled: true,
      },
    ],
    customers: [...customerMap.values()],
    reservations: [
      {
        id: dotyposReservationId,
        _branchId: branchId,
        _cloudId: cloudId,
        _customerId: customerId,
        _tableId: tableId,
        startDate: reservedFrom.toString(),
        endDate: reservedUntil.toString(),
        status: "CONFIRMED",
        seats: "1",
        note: `orderId:${reservation.id}`,
      },
    ],
  });

  const builds = { dotypos: 0, calendarResources: 0, calendar: 0 };
  const findCustomerCalls: string[] = [];
  const dotyposLayer = Layer.effect(
    DotyposService,
    Effect.sync(() => {
      builds.dotypos += 1;
      return {
        ...inMemoryDotypos.service,
        findCustomer: (input) =>
          Effect.sync(() => {
            const email = input.email?.trim().toLowerCase() ?? "";
            findCustomerCalls.push(email);
            const matched = [...customerMap.values()].filter(
              (customer) =>
                (customer.email?.trim().toLowerCase() ?? "") === email
            );
            const [first] = matched;
            return first && matched.length === 1
              ? { _tag: "Matched" as const, customer: first, matches: [first] }
              : { _tag: "NotFound" as const, matches: [] as const };
          }),
      };
    })
  );
  const calendarResourcesLayer = Layer.effect(
    CalendarResourceConfig,
    Effect.sync(() => {
      builds.calendarResources += 1;
      return {
        workspaceLimitationsCalendarId:
          workspaceLimitationsCalendarIdSchema.make(`${spec.label}-limits`),
        salesCalendarId: salesCalendarIdSchema.make(`${spec.label}-sales`),
      };
    })
  );
  const calendarLayer = Layer.unwrap(
    Effect.sync(() => {
      builds.calendar += 1;
      return GoogleCalendarServiceMock({
        listEvents: () => Effect.succeed([]),
      });
    })
  );

  const realLock = WorkspaceDatabaseAdvisoryLock.makeLayer(
    database.databasePool
  );
  const lockCalls: Array<readonly [string, string]> = [];
  const advisoryLockLayer = Layer.effect(
    WorkspaceDatabaseAdvisoryLock,
    Effect.map(WorkspaceDatabaseAdvisoryLock, (lock) =>
      WorkspaceDatabaseAdvisoryLock.of({
        withTransactionPermit: (effect) => lock.withTransactionPermit(effect),
        withLock: (key, effect) =>
          Effect.sync(() => {
            lockCalls.push(key);
          }).pipe(Effect.andThen(lock.withLock(key, effect))),
        withLocks: (keys, effect) =>
          Effect.sync(() => {
            lockCalls.push(...keys);
          }).pipe(Effect.andThen(lock.withLocks(keys, effect))),
      })
    )
  ).pipe(Layer.provide(realLock));

  const reviewAccountsLayer = ReviewAccounts.Default.pipe(
    Layer.provide(database.layer)
  );
  const processLayer = Layer.mergeAll(
    database.layer,
    advisoryLockLayer,
    reviewAccountsLayer
  );

  // Build CustomerReservationContainerLayers with ONLY process services (no startup config/providers/auth).
  const reservations = await Effect.runPromise(
    Effect.service(CustomerReservationLayers).pipe(
      Effect.provide(
        CustomerReservationContainerLayers.pipe(Layer.provide(processLayer))
      )
    )
  );

  const runtime = runtimeFor(spec.prNumber, "api");
  const binding = bindingFor(runtime);
  const configLayer = configured({
    ...runtimeSettingsFor(runtime),
    CHECKOUT_PAY_STATE_KEYS: keyMaterial(`status-pay-${spec.prNumber}`),
    ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: "SYNTHETIC_V1",
    ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_SYNTHETIC_V1: keyMaterial(
      `status-accounting-${spec.prNumber}`
    ),
    WORKSPACE_DEPLOYMENT_STAGE: "preview",
    WORKSPACE_PUBLIC_ORIGIN: `https://deskohub-synthetic-${spec.prNumber}.vercel.app`,
  });
  const providersLayer = previewExternalProviders({
    binding,
    role: "api",
    checkoutPayment: "mock",
    dotypos: dotyposLayer,
    calendarResources: calendarResourcesLayer,
    calendar: calendarLayer,
  });
  const requestScope = Layer.mergeAll(providersLayer, configLayer);

  const authFor = (session: CustomerAccountSession | null) =>
    Layer.succeed(CustomerAuthentication, {
      currentUser: Effect.succeed(session),
    });

  const readStatus = (
    targetOrderId: WorkspaceReservationId,
    session: CustomerAccountSession | null
  ) =>
    Effect.runPromise(
      readCustomerReservationStatus(
        targetOrderId,
        reservations,
        reservations.authorization.pipe(Layer.provide(authFor(session)))
      ).pipe(Effect.provide(requestScope))
    );

  const peekAccount = (session: CustomerAccountSession | null) =>
    Effect.runPromise(
      Effect.flatMap(CurrentCustomerAccount, (account) => account.peek).pipe(
        Effect.provide(
          reservations.currentAccount.pipe(
            Layer.provide(Layer.merge(authFor(session), requestScope))
          )
        )
      )
    );

  const quoteWithdrawal = (target: WorkspaceReservationId) =>
    Effect.runPromise(
      Effect.flatMap(WithdrawalService, (service) =>
        service.quote({
          accountId: author.accountId,
          locale: "en-US",
          contract: { kind: "reservation", id: target },
        })
      ).pipe(
        Effect.provide(
          reservations.withdrawals.pipe(
            Layer.provideMerge(
              Layer.merge(authFor(sessionOf(author)), requestScope)
            )
          )
        ),
        Effect.result
      )
    );

  const authorizeViewer = (
    input: Parameters<
      ReservationAuthorizationService["Service"]["authorizeViewer"]
    >[0],
    session: CustomerAccountSession | null
  ) =>
    Effect.runPromise(
      Effect.flatMap(ReservationAuthorizationService, (auth) =>
        auth.authorizeViewer(input)
      ).pipe(
        Effect.provide(
          reservations.authorization.pipe(
            Layer.provide(Layer.merge(authFor(session), requestScope))
          )
        )
      )
    );

  return {
    orderId: reservation.id,
    author,
    customerId,
    reservedFrom,
    reservedUntil,
    configLayer,
    lockCalls,
    builds,
    findCustomerCalls,
    readStatus,
    quoteWithdrawal,
    peekAccount,
    authorizeViewer,
  };
};

const seedInviteeRow = (
  database: WorkspacePostgresSuiteDatabase,
  configLayer: Layer.Layer<never>,
  orderId: WorkspaceReservationId,
  email: string,
  accessEndsAt: Temporal.Instant
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { transaction } = yield* WorkspaceDatabase;
      const sealed = yield* sealReservationPeople(
        {
          contactAttends: true,
          invitees: [InviteeEmail.make(email)],
        },
        accessEndsAt
      );
      yield* transaction(recordReservationInvitees(orderId, sealed));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          database.layer,
          ReservationInviteeEmailKeys.Live.pipe(Layer.provide(configLayer))
        )
      )
    )
  );

const suiteDatabase = await createWorkspacePostgresSuiteDatabase(
  "customer_reservation_status"
);

describe.skipIf(!suiteDatabase)(
  "CustomerReservationContainerLayers status path on disposable Postgres",
  () => {
    if (!suiteDatabase) return;
    const { db } = suiteDatabase;

    afterAll(() => suiteDatabase.close());

    test("two independent hosts over separate Postgres databases each authorize and read only their own fulfilled reservation", async () => {
      const leftDb = requireTestDatabase(
        await createWorkspacePostgresSuiteDatabase("status_host_left")
      );
      try {
        const rightDb = requireTestDatabase(
          await createWorkspacePostgresSuiteDatabase("status_host_right")
        );
        try {
          const hostA = await makeStatusHost(leftDb, {
            label: "host-a",
            prNumber: 9101,
            priceMinor: 39_000,
            reservedFrom: "2099-06-01T08:00:00Z",
            reservedUntil: "2099-06-01T16:00:00Z",
          });
          const hostASession = sessionOf(hostA.author);

          const peekA = await hostA.peekAccount(hostASession);
          expect(peekA).toMatchObject({
            kind: "linked",
            account: {
              accountId: hostA.author.accountId,
              dotyposCustomerId: hostA.customerId,
            },
          });
          expect(hostA.builds.dotypos).toBe(0);

          const [statusA, withdrawalA] = await hostA.readStatus(
            hostA.orderId,
            hostASession
          );
          expect(Option.isNone(withdrawalA)).toBe(true);
          expect(statusA).toMatchObject({
            orderId: hostA.orderId,
            kind: "cowork",
            status: "fulfilled",
            paymentStatus: "paid",
            fulfillmentStatus: "fulfilled",
            summary: {
              price: { value: 39_000, exponent: 2, currency: "CZK" },
            },
          });
          if (statusA.status !== "fulfilled" || !statusA.summary) {
            throw new Error("Expected fulfilled Host A status summary");
          }
          expect(statusA.summary.reservedFrom.equals(hostA.reservedFrom)).toBe(
            true
          );
          expect(
            statusA.summary.reservedUntil.equals(hostA.reservedUntil)
          ).toBe(true);
          expect(hostA.builds.dotypos).toBe(1);

          const hostB = await makeStatusHost(rightDb, {
            label: "host-b",
            prNumber: 9102,
            priceMinor: 49_000,
            reservedFrom: "2099-06-02T08:00:00Z",
            reservedUntil: "2099-06-02T16:00:00Z",
          });
          const hostBSession = sessionOf(hostB.author);

          const peekB = await hostB.peekAccount(hostBSession);
          expect(peekB).toMatchObject({
            kind: "linked",
            account: {
              accountId: hostB.author.accountId,
              dotyposCustomerId: hostB.customerId,
            },
          });
          expect(hostB.builds.dotypos).toBe(0);

          const [statusB, withdrawalB] = await hostB.readStatus(
            hostB.orderId,
            hostBSession
          );
          expect(Option.isNone(withdrawalB)).toBe(true);
          expect(statusB).toMatchObject({
            orderId: hostB.orderId,
            kind: "cowork",
            status: "fulfilled",
            paymentStatus: "paid",
            fulfillmentStatus: "fulfilled",
            summary: {
              price: { value: 49_000, exponent: 2, currency: "CZK" },
            },
          });
          if (statusB.status !== "fulfilled" || !statusB.summary) {
            throw new Error("Expected fulfilled Host B status summary");
          }
          expect(statusB.summary.reservedFrom.equals(hostB.reservedFrom)).toBe(
            true
          );
          expect(
            statusB.summary.reservedUntil.equals(hostB.reservedUntil)
          ).toBe(true);
          expect(hostB.builds.dotypos).toBe(1);
          expect(hostA.builds.dotypos).toBe(1);

          // Cross-host order lookups remain isolated as not_found.
          const [crossBToA] = await hostB.readStatus(
            hostA.orderId,
            hostBSession
          );
          expect(crossBToA.status).toBe("not_found");
          const [crossBWithHostASession] = await hostB.readStatus(
            hostA.orderId,
            hostASession
          );
          expect(crossBWithHostASession.status).toBe("not_found");
          const [crossAToB] = await hostA.readStatus(
            hostB.orderId,
            hostASession
          );
          expect(crossAToB.status).toBe("not_found");

          const [quoteA, quoteB] = await Promise.all([
            hostA.quoteWithdrawal(hostA.orderId),
            hostB.quoteWithdrawal(hostB.orderId),
          ]);
          expect(quoteA).toMatchObject({
            _tag: "Success",
            success: {
              contractId: hostA.orderId,
              receiptEmail: hostA.author.email,
              refundAmount: { value: 39_000, currency: "CZK" },
            },
          });
          expect(quoteB).toMatchObject({
            _tag: "Success",
            success: {
              contractId: hostB.orderId,
              receiptEmail: hostB.author.email,
              refundAmount: { value: 49_000, currency: "CZK" },
            },
          });
          for (const result of await Promise.all([
            hostA.quoteWithdrawal(hostB.orderId),
            hostB.quoteWithdrawal(hostA.orderId),
          ])) {
            expect(result).toMatchObject({
              _tag: "Failure",
              failure: { _tag: "WithdrawalRefusedError", reason: "not_found" },
            });
          }
        } finally {
          await rightDb.close();
        }
      } finally {
        await leftDb.close();
      }
    }, 30_000);

    test("authorizes an already-linked non-author viewer from Postgres without searching Dotypos", async () => {
      const host = await makeStatusHost(suiteDatabase, {
        label: "prelinked-viewer",
        prNumber: 9108,
        priceMinor: 39_000,
        reservedFrom: "2099-06-08T08:00:00Z",
        reservedUntil: "2099-06-08T16:00:00Z",
        authorLinked: false,
      });
      const recipient = await Effect.runPromise(
        workspaceFixtures(db).account("status-linked-recipient", {
          linkedCustomer: host.customerId,
        })
      );

      const [status] = await host.readStatus(
        host.orderId,
        sessionOf(recipient)
      );
      expect(status).toMatchObject({
        orderId: host.orderId,
        kind: "cowork",
        status: "fulfilled",
        paymentStatus: "paid",
        fulfillmentStatus: "fulfilled",
      });
      expect(
        host.lockCalls.some(([, key]) => key === recipient.accountId)
      ).toBe(true);
      expect(host.findCustomerCalls).toEqual([]);
    }, 30_000);

    test("auto-links an unlinked non-author viewer via real advisory lock and scoped Dotypos and persists the link in Postgres", async () => {
      const recipientEmail = testEmailAddress(
        `status-recipient-${crypto.randomUUID()}`
      );
      const host = await makeStatusHost(suiteDatabase, {
        label: "auto-link-viewer",
        prNumber: 9103,
        priceMinor: 39_000,
        reservedFrom: "2099-06-03T08:00:00Z",
        reservedUntil: "2099-06-03T16:00:00Z",
        authorLinked: false,
        customerEmail: recipientEmail,
      });
      const recipient = await Effect.runPromise(
        workspaceFixtures(db).account("status-unlinked-recipient", {
          email: recipientEmail,
        })
      );

      const [status] = await host.readStatus(
        host.orderId,
        sessionOf(recipient)
      );
      expect(status).toMatchObject({
        orderId: host.orderId,
        kind: "cowork",
        status: "fulfilled",
        paymentStatus: "paid",
        fulfillmentStatus: "fulfilled",
      });

      expect(
        host.lockCalls.some(([, key]) => key === recipient.accountId)
      ).toBe(true);
      expect(host.findCustomerCalls).toEqual([recipientEmail]);

      const [persisted] = await Effect.runPromise(
        db
          .select({ dotyposCustomerId: customerAccounts.dotyposCustomerId })
          .from(customerAccounts)
          .where(eq(customerAccounts.id, recipient.accountId))
      );
      expect(persisted?.dotyposCustomerId).toBe(host.customerId);
    }, 30_000);

    test("keeps author authorization lazy without building Dotypos until checkout status runs", async () => {
      const host = await makeStatusHost(suiteDatabase, {
        label: "lazy-auth",
        prNumber: 9104,
        priceMinor: 39_000,
        reservedFrom: "2099-06-04T08:00:00Z",
        reservedUntil: "2099-06-04T16:00:00Z",
      });

      const viewer = await host.authorizeViewer(
        { orderId: host.orderId, locale: "en-US", permission: "view-status" },
        sessionOf(host.author)
      );
      expect(viewer).toEqual(Option.some("customer"));
      expect(host.builds.dotypos).toBe(0);
    }, 30_000);

    test("denies bystanders, signed-out viewers, and deletion-pending accounts", async () => {
      const host = await makeStatusHost(suiteDatabase, {
        label: "denied-viewers",
        prNumber: 9105,
        priceMinor: 39_000,
        reservedFrom: "2099-06-05T08:00:00Z",
        reservedUntil: "2099-06-05T16:00:00Z",
      });
      const bystander = await Effect.runPromise(
        workspaceFixtures(db).account("status-bystander", {
          linkedCustomer: DotyposCustomerIdSchema.make(
            `cust-bystander-${crypto.randomUUID()}`
          ),
        })
      );
      const deleting = await Effect.runPromise(
        workspaceFixtures(db).account("status-deleting", {
          deletionRequested: true,
        })
      );

      const [bystanderStatus] = await host.readStatus(
        host.orderId,
        sessionOf(bystander)
      );
      expect(bystanderStatus.status).toBe("not_found");

      const [signedOutStatus] = await host.readStatus(host.orderId, null);
      expect(signedOutStatus.status).toBe("not_found");

      const [deletingStatus] = await host.readStatus(
        host.orderId,
        sessionOf(deleting)
      );
      expect(deletingStatus.status).toBe("not_found");
    }, 30_000);

    test("preserves review-account sandbox status and bystander isolation on real Postgres", async () => {
      const host = await makeStatusHost(suiteDatabase, {
        label: "review-sandbox",
        prNumber: 9106,
        priceMinor: 39_000,
        reservedFrom: "2099-06-06T08:00:00Z",
        reservedUntil: "2099-06-06T16:00:00Z",
      });
      const reviewAccount = await Effect.runPromise(
        workspaceFixtures(db).account("status-review", { review: true })
      );
      const bystander = await Effect.runPromise(
        workspaceFixtures(db).account("status-review-bystander", {
          linkedCustomer: DotyposCustomerIdSchema.make(
            `cust-review-bystander-${crypto.randomUUID()}`
          ),
        })
      );

      const reviewSession = sessionOf(reviewAccount);
      const peek = await host.peekAccount(reviewSession);
      expect(peek).toMatchObject({ kind: "review" });
      expect(host.builds.dotypos).toBe(0);

      const sampleOrderId = reviewSampleOrderId(
        reviewAccount.accountId,
        "past-cowork-day"
      );
      const [reviewStatus] = await host.readStatus(
        sampleOrderId,
        reviewSession
      );
      expect(reviewStatus).toMatchObject({
        orderId: sampleOrderId,
        kind: "cowork",
        status: "fulfilled",
        reviewSandbox: true,
      });

      const [bystanderStatus] = await host.readStatus(
        sampleOrderId,
        sessionOf(bystander)
      );
      expect(bystanderStatus.status).toBe("not_found");
    }, 30_000);

    test("authorizes invitees for door access over Postgres and sealed keys while keeping status denied", async () => {
      const host = await makeStatusHost(suiteDatabase, {
        label: "invitee-auth",
        prNumber: 9107,
        priceMinor: 39_000,
        reservedFrom: "2099-06-07T08:00:00Z",
        reservedUntil: "2099-06-07T16:00:00Z",
      });
      const invitee = await Effect.runPromise(
        workspaceFixtures(db).account("status-invitee", {
          linkedCustomer: DotyposCustomerIdSchema.make(
            `cust-invitee-${crypto.randomUUID()}`
          ),
        })
      );
      await seedInviteeRow(
        suiteDatabase,
        host.configLayer,
        host.orderId,
        invitee.email,
        host.reservedUntil
      );

      const inviteeSession = sessionOf(invitee);
      const accessViewer = await host.authorizeViewer(
        {
          orderId: host.orderId,
          locale: "en-US",
          permission: "view-access-code",
        },
        inviteeSession
      );
      expect(accessViewer).toEqual(Option.some("invitee"));

      const statusViewer = await host.authorizeViewer(
        { orderId: host.orderId, locale: "en-US", permission: "view-status" },
        inviteeSession
      );
      expect(statusViewer).toEqual(Option.none());

      const [inviteeStatus] = await host.readStatus(
        host.orderId,
        inviteeSession
      );
      expect(inviteeStatus.status).toBe("not_found");
    }, 30_000);
  }
);
