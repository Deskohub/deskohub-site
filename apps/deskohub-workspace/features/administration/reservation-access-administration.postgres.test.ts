import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import { DotyposService } from "@deskohub/dotypos";
import { EmailConfigTag, EmailServiceTag } from "@deskohub/email";
import { makeEmailProviderFake } from "@deskohub/email/testing";
import {
  AlgoPinSchema,
  IgloohomeDeviceIdSchema,
  IgloohomePinIdSchema,
  IgloohomeRequestError,
  IgloohomeService,
} from "@deskohub/igloohome";
import { testEmailAddress } from "@deskohub/test-email";
import { processPaidFulfillmentMessage } from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/paid-fulfillment-queue-consumer";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { storedActionOf } from "@deskohub/workspace-backend/shared/testing/administration-action-log-fixtures";
import { NodeCrypto } from "@effect/platform-node";
import { eq } from "drizzle-orm";
import { Effect, Layer, ManagedRuntime } from "effect";
import { reservationAccessGrants, workspaceReservations } from "@/db/schema";
import {
  CustomerEmailLocaleService,
  ReservationAuthorDirectory,
} from "@/features/account";
import { makeInvoiceCancellationTestKit } from "@/features/accounting/backend/invoice-cancellation.test-utils";
import { InvoiceCancellationNotices } from "@/features/accounting/backend/invoice-cancellation-notices";
import { InvoiceEmailDeliveryService } from "@/features/accounting/backend/invoice-email-delivery.service";
import { ReservationInvoiceService } from "@/features/accounting/backend/reservation-invoice.service";
import { recordCheckoutAnalytics } from "@/features/checkout/backend/analytics/checkout-analytics.service.mock";
import { FulfillmentLedger } from "@/features/checkout/backend/fulfillment/fulfillment-ledger.repository";
import { WorkspaceCheckoutNetworkDetailsService } from "@/features/checkout/backend/fulfillment/network-details.service";
import { ReservationFulfillment } from "@/features/checkout/backend/fulfillment/reservation-fulfillment.service";
import { WorkspaceReservationEmailService } from "@/features/checkout/backend/fulfillment/workspace-reservation-email.service";
import { WorkspaceCheckoutAccessCodeService } from "@/features/checkout/backend/reservation/access-code.service";
import { WorkspaceReservationService } from "@/features/reservation/backend/workspace-reservation.service";
import { workspaceReservationDetailsFixture } from "@/features/reservation/backend/workspace-reservation.test-utils";
import { ReservationAccessRepository } from "@/features/reservation-access/backend/reservation-access.repository";
import { ReservationAccessService } from "@/features/reservation-access/backend/reservation-access.service";
import { NoReservationInvitations } from "@/features/reservation-invitees/backend/reservation-invitees.test-utils";
import { dotyposCustomerFixture } from "@/shared/testing/dotypos-customer.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { ReservationAccessAdministration } from "./reservation-access-administration.service";

const testDatabase = await createWorkspacePostgresSuiteDatabase(
  "reservation_access_administration"
);
afterAll(() => testDatabase?.close());

const reservedFrom = Temporal.Instant.from("2099-07-01T08:00:00Z");
const issuedColumns = {
  providerCredentialId: IgloohomePinIdSchema.make("synthetic-first-pin"),
  issuedAt: Temporal.Instant.from("2026-05-01T10:00:00Z"),
  accessCode: AlgoPinSchema.make("975318642"),
};
const failedColumns = (failureCode: string) => ({
  failedAt: Temporal.Instant.from("2026-05-01T10:00:00Z"),
  failureCode,
});
const grantColumns = {
  issued: issuedColumns,
  failed: failedColumns("provider_request_rejected"),
  uncertain: failedColumns("provider_outcome_ambiguous"),
};

const accessNotIssued = "failed: ReservationAccessAdministrationError";
const stillOwed = "failed: ReservationFulfillmentIncomplete";

/**
 * One paid booking whose door access staff change through the real access
 * service, fulfillment, invoices and records. The lock, Dotypos and the email
 * provider are faked.
 */
const setUp = async (options: {
  readonly grant: keyof typeof grantColumns;
  /** Whether the customer already has the confirmation; true by default. */
  readonly fulfilled?: boolean;
  /** Whether the customer asked for an invoice, which isn't issued yet. */
  readonly owesInvoice?: boolean;
}) => {
  const database = requireTestDatabase(testDatabase);
  const kit = makeInvoiceCancellationTestKit(database);
  const { administrator } = await kit.makeActor("access-records");
  const { reservation } = await kit.createPaidReservation(
    options.owesInvoice
      ? {
          billing: {
            purpose: "personal",
            invoice: "requested",
            address: {
              line1: "Synthetic 1",
              city: "Praha",
              postalCode: "100 00",
              country: "CZ",
            },
          },
        }
      : {}
  );
  const { id: reservationId, dotyposReservationId } = reservation;
  let reservedUntil = Temporal.Instant.from("2099-07-01T16:00:00Z");
  if (options.fulfilled === false) {
    await Effect.runPromise(
      database.db
        .update(workspaceReservations)
        .set({ fulfillmentState: "not_started", fulfilledAt: null })
        .where(eq(workspaceReservations.id, reservationId))
    );
  }
  await Effect.runPromise(
    database.db.insert(reservationAccessGrants).values({
      workspaceReservationId: reservationId,
      deviceId: IgloohomeDeviceIdSchema.make("fixture-ek1"),
      state: options.grant,
      accessName: "Deskohub synthetic",
      scheduledAccessStartsAt: reservedFrom,
      accessStartsAt: reservedFrom,
      accessEndsAt: reservedUntil,
      ...grantColumns[options.grant],
    })
  );

  let lockAnswers = true;
  let codesProgrammed = 0;
  let whileConfirming = Effect.void;
  const provider = makeEmailProviderFake();
  const mail = EmailServiceTag.Default.pipe(
    Layer.provideMerge(
      Layer.merge(
        provider.layer,
        Layer.succeed(EmailConfigTag, {
          defaultFrom: { email: testEmailAddress("workspace") },
        })
      )
    )
  );
  const locale = Layer.mock(CustomerEmailLocaleService, {
    byDotyposCustomer: () =>
      Effect.as(
        Effect.suspend(() => whileConfirming),
        { kind: "guest" }
      ),
  });
  const reservations = Layer.mock(WorkspaceReservationService, {
    getAccessTarget: () => Effect.sync(() => ({ reservedFrom, reservedUntil })),
    getReservation: () =>
      Effect.sync(() =>
        workspaceReservationDetailsFixture({
          id: reservationId,
          dotyposReservationId,
          dotyposCustomerId: reservation.dotyposCustomerId,
          customer: {
            ...dotyposCustomerFixture(reservation.dotyposCustomerId),
            email: testEmailAddress("access-records"),
          },
          reservedFrom,
          reservedUntil,
        })
      ),
  });
  const access = ReservationAccessService.Default.pipe(
    Layer.provide(ReservationAccessRepository.Default),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(
      Layer.mock(IgloohomeService, {
        issueHourlyAlgoPin: () =>
          Effect.suspend(() => {
            if (!lockAnswers) {
              return Effect.fail(
                new IgloohomeRequestError({
                  operation: "issue_hourly_algopin",
                  outcome: "rejected",
                  message: "synthetic provider failure",
                })
              );
            }
            codesProgrammed += 1;
            return Effect.succeed({
              pin: AlgoPinSchema.make(`24681357${codesProgrammed}`),
              pinId: IgloohomePinIdSchema.make(`pin-${codesProgrammed}`),
            });
          }),
      })
    )
  );
  const fulfillment = ReservationFulfillment.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        FulfillmentLedger.Default,
        recordCheckoutAnalytics().layer,
        reservations,
        locale,
        Layer.mock(DotyposService, {
          updateCustomerBillingDetails: () => Effect.void,
        }),
        WorkspaceCheckoutAccessCodeService.Default.pipe(Layer.provide(access)),
        Layer.mock(ReservationAuthorDirectory, {
          describe: () => Effect.succeed(new Map()),
        }),
        ReservationInvoiceService.Default.pipe(
          Layer.provide(InvoiceEmailDeliveryService.Default),
          Layer.provide(InvoiceCancellationNotices.Default),
          Layer.provide(
            Layer.mock(DotyposService, {
              updateCustomerBillingDetails: () => Effect.void,
            })
          )
        ),
        WorkspaceReservationEmailService.Default.pipe(
          Layer.provide(NoReservationInvitations),
          Layer.provide(WorkspaceCheckoutNetworkDetailsService.Default),
          Layer.provide(locale)
        )
      )
    ),
    Layer.provide(mail),
    Layer.provide(WorkspaceReservationRepository.Default)
  );
  const runtime = ManagedRuntime.make(
    ReservationAccessAdministration.Default.pipe(
      Layer.provide(Layer.mergeAll(access, fulfillment, reservations)),
      Layer.provideMerge(kit.layer())
    )
  );
  const queue = ManagedRuntime.make(
    Layer.merge(fulfillment, FulfillmentLedger.Default).pipe(
      Layer.provideMerge(kit.layer())
    )
  );
  /** Runs one administrator change and answers what its record says. */
  const record = async (
    mutation: Parameters<
      ReservationAccessAdministration["Service"]["mutate"]
    >[0]
  ) =>
    (
      await runtime.runPromise(
        storedActionOf(
          `administration.mutateReservationAccess.${mutation.kind}`,
          administrator,
          Effect.gen(function* () {
            const administration = yield* ReservationAccessAdministration;
            return yield* administration.mutate(mutation);
          })
        )
      )
    ).record;

  return {
    refresh: () => record({ kind: "reissue", reservationId }),
    retry: () => record({ kind: "retry-failed", reservationId }),
    confirmRemoval: () =>
      record({
        kind: "confirm-provider-credential-removed",
        providerCredentialRemoved: true,
        reservationId,
      }),
    /** Delivers the order's own queue message; answers whether it is done. */
    deliverQueueMessage: () =>
      queue.runPromise(
        processPaidFulfillmentMessage({ orderId: reservationId }).pipe(
          Effect.isSuccess
        )
      ),
    grant: () =>
      kit.query(
        "select * from reservation_access_grants where workspace_reservation_id = $1",
        [reservationId]
      ),
    codesProgrammed: () => codesProgrammed,
    /** Another run takes the access over once this one has issued it. */
    takeOverAs: (state: "pending" | "provisioning") => {
      whileConfirming = Effect.asVoid(
        Effect.promise(() =>
          kit.query(
            `update reservation_access_grants
             set state = $2, provisioning_started_at = now()
             where workspace_reservation_id = $1`,
            [reservationId, state]
          )
        )
      );
    },
    extendBooking: () => {
      reservedUntil = reservedUntil.add({ hours: 2 });
    },
    lockAnswers: (next: boolean) => {
      lockAnswers = next;
    },
    /** Refuses the emails whose idempotency key `refused` matches. */
    refuseEmails: (refused: (key: string) => boolean) =>
      provider.respondWith((key) => (refused(key) ? "refuse" : "accept")),
    [Symbol.asyncDispose]: async () => {
      await runtime.dispose();
      await queue.dispose();
    },
  };
};

const every = () => true;
const none = () => false;

describe.skipIf(!testDatabase)(
  "What the record of a door access change says, on disposable Postgres",
  () => {
    test("refreshing access that is still valid changed nothing", async () => {
      await using booking = await setUp({ grant: "issued" });
      const before = await booking.grant();

      expect(await booking.refresh()).toBe("replayed");
      expect(await booking.grant()).toEqual(before);
      expect(booking.codesProgrammed()).toBe(0);
    });

    test("refreshing access for changed hours made it once", async () => {
      await using booking = await setUp({ grant: "issued" });
      booking.extendBooking();
      booking.lockAnswers(false);
      expect(await booking.refresh()).toBe(accessNotIssued);
      booking.lockAnswers(true);
      expect(await booking.retry()).toBe("succeeded");
      expect(await booking.refresh()).toBe("replayed");
      booking.extendBooking();
      expect(await booking.refresh()).toBe("succeeded");
      expect(booking.codesProgrammed()).toBe(2);
    });

    test("refreshing valid access follows the confirmation the customer is owed", async () => {
      await using booking = await setUp({ grant: "issued", fulfilled: false });
      booking.refuseEmails(every);
      expect(await booking.refresh()).toBe(stillOwed);
      booking.refuseEmails(none);
      expect(await booking.refresh()).toBe("succeeded");
      expect(await booking.refresh()).toBe("replayed");
      expect(booking.codesProgrammed()).toBe(0);
    });

    test("refreshing valid access follows the invoice the customer is owed", async () => {
      await using booking = await setUp({ grant: "issued", owesInvoice: true });
      booking.refuseEmails(every);
      // The invoice is issued, although its email fails.
      expect(await booking.refresh()).toBe("succeeded");
      expect(await booking.refresh()).toBe(stillOwed);
      booking.refuseEmails((key) => key.includes("-internal-"));
      expect(await booking.refresh()).toBe("succeeded");
      expect(await booking.refresh()).toBe(stillOwed);
      booking.refuseEmails(none);
      expect(await booking.refresh()).toBe("succeeded");
      expect(await booking.refresh()).toBe("replayed");
    });

    test("retrying failed access follows the access, not the confirmation after it", async () => {
      await using booking = await setUp({ grant: "failed", fulfilled: false });
      booking.lockAnswers(false);
      expect(await booking.retry()).toBe(accessNotIssued);
      booking.lockAnswers(true);
      booking.refuseEmails(every);
      expect(await booking.retry()).toBe("succeeded");
      // A retry of issued access doesn't send the owed confirmation.
      booking.refuseEmails(none);
      expect(await booking.retry()).toBe("replayed");
    });

    test.each(["pending", "provisioning"] as const)(
      "access another run is issuing again, now %s, is pending",
      async (state) => {
        await using booking = await setUp({
          grant: "failed",
          fulfilled: false,
        });
        booking.takeOverAs(state);
        expect(await booking.retry()).toBe("pending");
        expect(await booking.grant()).toMatchObject([{ state }]);
      }
    );

    // Nothing stored says whether that message still comes, so the record
    // doesn't guess: the documented exception to `pending`.
    test.each([
      ["confirmation", { grant: "issued", fulfilled: false }, stillOwed],
      ["invoice", { grant: "issued", owesInvoice: true }, stillOwed],
      ["door code", { grant: "failed", fulfilled: false }, accessNotIssued],
    ] as const)(
      "a change that couldn't complete the %s failed, although the order's own queue message completes it later",
      async (owed, booked, recorded) => {
        await using booking = await setUp(booked);
        booking.refuseEmails(every);
        booking.lockAnswers(owed !== "door code");
        expect(await booking.deliverQueueMessage()).toBe(false);
        expect(
          await (owed === "door code" ? booking.retry() : booking.refresh())
        ).toBe(recorded);
        booking.refuseEmails(none);
        booking.lockAnswers(true);
        expect(await booking.deliverQueueMessage()).toBe(true);
        expect(await booking.refresh()).toBe("replayed");
      }
    );

    test("a confirmed removal is done once the new access is issued", async () => {
      await using booking = await setUp({ grant: "uncertain" });
      booking.lockAnswers(false);
      expect(await booking.confirmRemoval()).toBe(accessNotIssued);
      booking.lockAnswers(true);
      // The old code is confirmed gone, so what is left is a plain retry.
      expect(await booking.confirmRemoval()).toBe(accessNotIssued);
      expect(await booking.retry()).toBe("succeeded");
      expect(await booking.confirmRemoval()).toBe("replayed");
      expect(booking.codesProgrammed()).toBe(1);

      await using removed = await setUp({ grant: "uncertain" });
      expect(await removed.confirmRemoval()).toBe("succeeded");
      expect(await removed.confirmRemoval()).toBe("replayed");
    });
  }
);
