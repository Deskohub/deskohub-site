import { previewReservationHost } from "@deskohub/workspace-backend/features/customer-api/preview-reservation-host.test-utils";
import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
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
import { reviewSampleOrderId } from "@deskohub/workspace-backend/features/review-accounts/backend/review-sample-order-id";
import { WithdrawalService } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal.service";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { InviteeEmail } from "@deskohub/workspace-domain/features/reservation-invitees/reservation-people";
import { eq } from "drizzle-orm";
import { Effect, Layer, Option } from "effect";
import { customerAccounts } from "@/db/schema";
import { testSessionProfile } from "@/features/account/backend/customer-authentication.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
  type WorkspacePostgresSuiteDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import {
  type PreviewReservationSpec,
  seedPreviewReservation,
} from "./preview-reservation-host.test-utils";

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

const makeStatusHost = async (
  database: WorkspacePostgresSuiteDatabase,
  spec: PreviewReservationSpec
) => {
  const host = previewReservationHost(
    database,
    spec,
    await seedPreviewReservation(database.db, spec)
  );

  // Build CustomerReservationContainerLayers with ONLY process services (no startup config/providers/auth).
  const reservations = await Effect.runPromise(
    Effect.service(CustomerReservationLayers).pipe(
      Effect.provide(
        CustomerReservationContainerLayers.pipe(
          Layer.provide(host.processLayer)
        )
      )
    )
  );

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
      ).pipe(Effect.provide(host.requestScope))
    );

  const peekAccount = (session: CustomerAccountSession | null) =>
    Effect.runPromise(
      Effect.flatMap(CurrentCustomerAccount, (account) => account.peek).pipe(
        Effect.provide(
          reservations.currentAccount.pipe(
            Layer.provide(Layer.merge(authFor(session), host.requestScope))
          )
        )
      )
    );

  const quoteWithdrawal = (target: WorkspaceReservationId) =>
    Effect.runPromise(
      Effect.flatMap(WithdrawalService, (service) =>
        service.quote({
          accountId: host.author.accountId,
          locale: "en-US",
          contract: { kind: "reservation", id: target },
        })
      ).pipe(
        Effect.provide(
          reservations.withdrawals.pipe(
            Layer.provideMerge(
              Layer.merge(authFor(sessionOf(host.author)), host.requestScope)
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
            Layer.provide(Layer.merge(authFor(session), host.requestScope))
          )
        )
      )
    );

  return {
    orderId: host.orderId,
    author: host.author,
    customerId: host.customerId,
    reservedFrom: host.reservedFrom,
    reservedUntil: host.reservedUntil,
    configLayer: host.configLayer,
    lockCalls: host.lockCalls,
    builds: host.builds,
    findCustomerCalls: host.findCustomerCalls,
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
