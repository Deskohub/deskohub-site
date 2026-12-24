import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import {
  DotyposReservationSchema,
  DotyposService,
  RestoreCancelledReservationResult,
} from "@deskohub/dotypos";
import {
  EmailConfigTag,
  EmailServiceTag,
} from "@deskohub/email/backend/service";
import { makeEmailProviderFake } from "@deskohub/email/testing";
import { testEmailAddress } from "@deskohub/test-email";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { getCoworkReservationInterval } from "@deskohub/workspace-domain/features/reservation/cowork-reservation-time";
import { Effect, Layer, ManagedRuntime, Schema } from "effect";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { CustomerEmailLocaleService } from "@/features/account/backend/customer-email-locale.service";
import { InvoiceCancellationService } from "@/features/accounting/backend/invoice-cancellation.service";
import { makeInvoiceCancellationTestKit } from "@/features/accounting/backend/invoice-cancellation.test-utils";
import { ReservationInvoiceService } from "@/features/accounting/backend/reservation-invoice.service";
import { WorkspaceCheckoutNetworkDetailsService } from "@/features/checkout/backend/fulfillment/network-details.service";
import { PaidFulfillmentQueueService } from "@/features/checkout/backend/fulfillment/paid-fulfillment-queue.service";
import { WorkspaceReservationEmailService } from "@/features/checkout/backend/fulfillment/workspace-reservation-email.service";
import { PaymentRefundService } from "@/features/checkout/backend/payment/payment-refund.service";
import { WorkspaceTableAssignmentService } from "@/features/checkout/backend/reservation/workspace-table-assignment.service";
import { WorkspaceReservationService } from "@/features/reservation/backend/workspace-reservation.service";
import { workspaceReservationDetailsFixture } from "@/features/reservation/backend/workspace-reservation.test-utils";
import { ReservationAccessService } from "@/features/reservation-access";
import { NoReservationInvitations } from "@/features/reservation-invitees/backend/reservation-invitees.test-utils";
import { dotyposCustomerFixture } from "@/shared/testing/dotypos-customer.test-utils";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { ReservationAdministrationService } from "./reservation-administration.service";
import { ReservationRestorationService } from "./reservation-restoration.service";

const testDatabase = await createWorkspacePostgresSuiteDatabase(
  "reservation_notice_emails"
);
afterAll(() => testDatabase?.close());

/**
 * One paid booking that staff cancel and restore through the real services,
 * reservation records and email service. Dotypos and the door are faked. The
 * email provider remembers each key as Resend does within 24 hours: a repeat
 * answers as accepted without mailing, and changed content is refused.
 */
const setUp = async () => {
  const database = requireTestDatabase(testDatabase);
  const kit = makeInvoiceCancellationTestKit(database);
  const { reservation } = await kit.createPaidReservation();
  const actor = await kit.makeActor(`reservation-notices-${reservation.id}`);
  const dotyposReservationId = requireValue(
    reservation.dotyposReservationId,
    "Expected a Dotypos reservation"
  );
  let status: "CONFIRMED" | "CANCELLED" = "CONFIRMED";
  let interval = getCoworkReservationInterval("open-space", "2099-01-01");
  const dotyposReservation = () =>
    Schema.decodeSync(DotyposReservationSchema)({
      id: dotyposReservationId,
      _branchId: "branch",
      _cloudId: "cloud",
      _customerId: reservation.dotyposCustomerId,
      _tableId: "table",
      startDate: interval.startsAt,
      endDate: interval.endsAt,
      seats: "1",
      status,
    });
  const details = () =>
    workspaceReservationDetailsFixture({
      id: reservation.id,
      dotyposCustomerId: reservation.dotyposCustomerId,
      dotyposReservationId,
      customer: {
        ...dotyposCustomerFixture(reservation.dotyposCustomerId),
        email: testEmailAddress("reservation-notices"),
      },
      reservedFrom: Temporal.Instant.from(interval.startsAt),
      reservedUntil: Temporal.Instant.from(interval.endsAt),
      providerStatus: status,
    });

  const provider = makeEmailProviderFake();
  const emails = WorkspaceReservationEmailService.Default.pipe(
    Layer.provide(EmailServiceTag.Default),
    Layer.provide(
      Layer.mergeAll(
        provider.layer,
        Layer.succeed(EmailConfigTag, {
          defaultFrom: { email: testEmailAddress("workspace") },
        }),
        NoReservationInvitations,
        WorkspaceCheckoutNetworkDetailsService.Default,
        Layer.mock(CustomerEmailLocaleService, {
          byDotyposCustomer: () => Effect.succeed({ kind: "guest" }),
        })
      )
    )
  );
  const runtime = ManagedRuntime.make(
    ReservationAdministrationService.Default.pipe(
      Layer.provide(ReservationRestorationService.Default),
      Layer.provideMerge(emails),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(DotyposService, {
            cancelReservation: () =>
              Effect.sync(() => {
                status = "CANCELLED";
              }),
            getReservationWithoutCustomer: () =>
              Effect.sync(dotyposReservation),
            restoreCancelledReservation: () =>
              Effect.sync(() => {
                status = "CONFIRMED";
                return RestoreCancelledReservationResult.Restored({
                  reservation: dotyposReservation(),
                });
              }),
          }),
          Layer.mock(InvoiceCancellationService, {
            planForReservation: () => Effect.succeed(null),
            recordForReservation: () => Effect.succeed(null),
          }),
          Layer.mock(PaidFulfillmentQueueService, {}),
          Layer.mock(PaymentRefundService, {
            reconcileReservationRefunds: () => Effect.succeed([]),
          }),
          Layer.mock(ReservationAccessService, {
            loadGrant: () => Effect.succeed(null),
            prepareRestoredAccess: () => Effect.succeed("issue"),
            issueRestoredAccess: () => Effect.succeed("failed"),
          }),
          Layer.mock(ReservationInvoiceService, {
            issueAfterFulfillment: () => Effect.void,
          }),
          Layer.mock(WorkspaceReservationService, {
            getReservation: () => Effect.sync(details),
          }),
          Layer.mock(WorkspaceTableAssignmentService, {
            getAssignedTableAvailability: () => Effect.succeed("available"),
          })
        )
      ),
      Layer.provide(WorkspaceReservationRepository.Default),
      Layer.provide(WorkspaceDatabaseAdvisoryLock.Default),
      Layer.provide(kit.layer())
    )
  );

  return {
    provider,
    cancel: () =>
      runtime.runPromise(
        Effect.flatMap(ReservationAdministrationService, (service) =>
          service.cancel({
            actor,
            reservationId: reservation.id,
            sendCancellationEmail: true,
          })
        )
      ),
    restore: () =>
      runtime.runPromise(
        Effect.flatMap(ReservationAdministrationService, (service) =>
          service.restore({
            actor,
            reservationId: reservation.id,
            acknowledgeRefundedPayment: false,
            sendRestorationEmail: true,
          })
        )
      ),
    /** Moves the booking to another day, which its emails state. */
    moveDay: () => {
      interval = getCoworkReservationInterval("open-space", "2099-01-02");
    },
    /** Sends the stored cancellation's email again, as a retry does. */
    resendCancellationEmail: async () => {
      const [stored] = await kit.query<{ cancelled_at: string }>(
        `select to_json(reservation_cancelled_at)#>>'{}' as cancelled_at
         from workspace_reservations where id = $1`,
        [reservation.id]
      );
      const { cancelled_at } = requireValue(stored, "Expected a reservation");
      await runtime.runPromise(
        Effect.flatMap(WorkspaceReservationEmailService, (service) =>
          service.sendCancellationEmail({
            reservation: details(),
            cancelledAt: Temporal.Instant.from(cancelled_at),
            returnedEntry: null,
          })
        )
      );
    },
    /** The category of every email that reached the customer, in order. */
    mailedCategories: () => {
      const seen = new Set<string>();
      return provider.requests().flatMap(({ key, payload }) => {
        if (seen.has(key)) return [];
        seen.add(key);
        return JSON.parse(payload).flatMap(
          ({ tags }: { readonly tags: readonly string[] }) => tags
        );
      });
    },
    close: () => runtime.dispose(),
  };
};

const cancellation = "workspace-reservation-cancellation";
const restoration = "workspace-reservation-restoration";

describe.skipIf(!testDatabase)(
  "Reservation notice emails on disposable Postgres",
  () => {
    test("mails every cancellation and restoration of one day", async () => {
      const booking = await setUp();
      try {
        const reported = [
          (await booking.cancel()).email,
          (await booking.restore()).email,
          (await booking.cancel()).email,
          (await booking.restore()).email,
        ];

        expect(booking.mailedCategories()).toEqual([
          cancellation,
          restoration,
          cancellation,
          restoration,
        ]);
        expect(booking.provider.mailed()).toHaveLength(4);
        expect(reported).toEqual(["sent", "sent", "sent", "sent"]);
      } finally {
        await booking.close();
      }
    });

    test("mails the second cancellation of a booking moved since its first", async () => {
      const booking = await setUp();
      try {
        await booking.cancel();
        await booking.restore();
        booking.moveDay();

        expect((await booking.cancel()).email).toBe("sent");
        expect(booking.mailedCategories()).toEqual([
          cancellation,
          restoration,
          cancellation,
        ]);
        expect(booking.provider.mailed()).toHaveLength(3);
      } finally {
        await booking.close();
      }
    });

    test("mails one cancellation once, however often it is sent or requested again", async () => {
      const booking = await setUp();
      try {
        expect(await booking.cancel()).toMatchObject({
          outcome: "cancelled",
          email: "sent",
        });
        await booking.resendCancellationEmail();

        expect(booking.provider.requests()).toHaveLength(2);
        expect(booking.provider.mailed()).toHaveLength(1);

        // Asking to cancel again sends nothing and doesn't claim it did.
        expect(await booking.cancel()).toMatchObject({
          outcome: "already_cancelled",
          email: "not_requested",
        });
        expect(booking.provider.requests()).toHaveLength(2);
      } finally {
        await booking.close();
      }
    });
  }
);
