import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import {
  type DotyposOperation,
  DotyposReservationSchema,
  DotyposService,
  DotyposUnavailable,
  RestoreCancelledReservationResult,
} from "@deskohub/dotypos";
import { EmailDeliveryIdSchema } from "@deskohub/email";
import {
  EmailConfigTag,
  EmailServiceTag,
} from "@deskohub/email/backend/service";
import { makeEmailProviderFake } from "@deskohub/email/testing";
import { testEmailAddress } from "@deskohub/test-email";
import { reservationStatusCondition } from "@deskohub/workspace-backend/features/administration/reservation-status-condition";
import { reservationRecordFactsSelection } from "@deskohub/workspace-backend/features/administration/reservation-status-facts";
import { restorationEmailDeliveryReports } from "@deskohub/workspace-backend/features/reservation/backend/restoration-email-delivery";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import {
  deliveryReportEmailId,
  deliveryReportEventId,
  dispatchDeliveryReport,
} from "@deskohub/workspace-backend/shared/backend/email/delivery-reports";
import { storedActionOf } from "@deskohub/workspace-backend/shared/testing/administration-action-log-fixtures";
import type { ReservationBillingSelection } from "@deskohub/workspace-domain/features/accounting/reservation-billing-selection.i18n";
import { getCoworkReservationInterval } from "@deskohub/workspace-domain/features/reservation/cowork-reservation-time";
import { eq, sql } from "drizzle-orm";
import { Effect, Layer, ManagedRuntime, Schema } from "effect";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { workspaceReservations } from "@/db/schema";
import { CustomerEmailLocaleService } from "@/features/account/backend/customer-email-locale.service";
import { InvoiceCancellationService } from "@/features/accounting/backend/invoice-cancellation.service";
import { makeInvoiceCancellationTestKit } from "@/features/accounting/backend/invoice-cancellation.test-utils";
import { InvoiceCancellationNotices } from "@/features/accounting/backend/invoice-cancellation-notices";
import { InvoiceEmailDeliveryService } from "@/features/accounting/backend/invoice-email-delivery.service";
import { ReservationInvoiceService } from "@/features/accounting/backend/reservation-invoice.service";
import { WorkspaceCheckoutNetworkDetailsService } from "@/features/checkout/backend/fulfillment/network-details.service";
import {
  PaidFulfillmentQueueError,
  PaidFulfillmentQueueService,
} from "@/features/checkout/backend/fulfillment/paid-fulfillment-queue.service";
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
import type { ReservationRestorationInput } from "./contracts";
import { ReservationAdministrationService } from "./reservation-administration.service";
import { ReservationRestorationService } from "./reservation-restoration.service";

const testDatabase = await createWorkspacePostgresSuiteDatabase(
  "reservation_notice_emails"
);
afterAll(() => testDatabase?.close());

/**
 * One paid booking that staff cancel and restore through the real services,
 * records, invoices and email service. Dotypos and the door are faked. The
 * email provider remembers each key as Resend does within 24 hours: a repeat
 * answers as accepted without mailing, and changed content is refused.
 */
const setUp = async (
  options: {
    /** Invoices the booking, for a buyer frozen at payment or named later. */
    readonly invoice?: {
      readonly billing?: ReservationBillingSelection;
    };
    /** The buyer an uninvoiced booking asked at payment to be invoiced. */
    readonly requested?: ReservationBillingSelection;
  } = {}
) => {
  const database = requireTestDatabase(testDatabase);
  const kit = makeInvoiceCancellationTestKit(database);
  const { reservation } = await (options.invoice
    ? kit.issueReservationInvoice(options.invoice)
    : kit.createPaidReservation({ billing: options.requested }));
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
  let queueAnswers = true;
  const refusedByDotypos = new Set<DotyposOperation>();
  const dotyposAnswers = (operation: DotyposOperation) =>
    Effect.suspend(() =>
      refusedByDotypos.has(operation)
        ? Effect.fail(new DotyposUnavailable({ operation, reason: "server" }))
        : Effect.void
    );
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
  const invoices = Layer.mergeAll(
    InvoiceCancellationService.Default,
    ReservationInvoiceService.Default.pipe(
      Layer.provide(InvoiceEmailDeliveryService.Default)
    )
  ).pipe(
    Layer.provide(InvoiceCancellationNotices.Default),
    Layer.provide(mail)
  );
  const emails = WorkspaceReservationEmailService.Default.pipe(
    Layer.provide(mail),
    Layer.provide(
      Layer.mergeAll(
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
      Layer.provide(invoices),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(DotyposService, {
            setReservationStatusIf: () =>
              dotyposAnswers("setReservationStatusIf").pipe(
                Effect.map(() => {
                  status = "CANCELLED";
                  return dotyposReservation();
                })
              ),
            getCustomer: () =>
              Effect.sync(() => details().customer).pipe(Effect.asSome),
            updateCustomerBillingDetails: () =>
              dotyposAnswers("updateCustomerBillingDetails"),
            getReservationWithoutCustomer: () =>
              Effect.sync(dotyposReservation),
            restoreCancelledReservation: () =>
              dotyposAnswers("restoreCancelledReservation").pipe(
                Effect.map(() => {
                  status = "CONFIRMED";
                  return RestoreCancelledReservationResult.Restored({
                    reservation: dotyposReservation(),
                  });
                })
              ),
          }),
          Layer.mock(PaidFulfillmentQueueService, {
            enqueue: () =>
              queueAnswers
                ? Effect.void
                : Effect.fail(
                    new PaidFulfillmentQueueError({ message: "Queue is down." })
                  ),
          }),
          Layer.mock(PaymentRefundService, {
            reconcileReservationRefunds: () => Effect.succeed([]),
          }),
          Layer.mock(ReservationAccessService, {
            loadGrant: () => Effect.succeed(null),
            prepareRestoredAccess: () => Effect.succeed("issue"),
            issueRestoredAccess: () => Effect.succeed("failed"),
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
      Layer.provideMerge(kit.layer())
    )
  );
  /** Runs one administrator change and answers what its record says. */
  const record = async <A, E>(
    operation:
      | "administration.cancelReservation"
      | "administration.restoreReservation",
    change: (
      service: ReservationAdministrationService["Service"]
    ) => Effect.Effect<A, E>
  ) =>
    (
      await runtime.runPromise(
        storedActionOf(
          operation,
          actor.administrator,
          Effect.flatMap(ReservationAdministrationService, change)
        )
      )
    ).record;

  const change = {
    actor,
    reservationId: reservation.id,
  };
  return {
    provider,
    /** Dotypos refuses these operations from now on, and no others. */
    refuseInDotypos: (...operations: DotyposOperation[]) => {
      refusedByDotypos.clear();
      for (const operation of operations) refusedByDotypos.add(operation);
    },
    stopQueue: () => {
      queueAnswers = false;
    },
    recordCancel: () =>
      record("administration.cancelReservation", (service) =>
        service.cancel({
          ...change,
          sendCancellationEmail: true,
          confirmedConsequences: {
            invoice: options.invoice !== undefined,
            customerNotice: false,
          },
        })
      ),
    recordRestore: (
      email: Pick<
        ReservationRestorationInput,
        "declineOwedRestorationEmail" | "sendRestorationEmail"
      > = { sendRestorationEmail: true }
    ) =>
      record("administration.restoreReservation", (service) =>
        service.restore({
          ...change,
          acknowledgeRefundedPayment: false,
          ...email,
        })
      ),
    /** Another run claims the cancellation, `seconds` ago. */
    claimCancellation: (seconds: number) =>
      kit.query(
        `update workspace_reservations set reservation_state = 'cancelling',
           updated_at = now() - make_interval(secs => $2) where id = $1`,
        [reservation.id, seconds]
      ),
    /** The cancellation and what it leaves to finish later, as stored. */
    stored: async () =>
      (
        await kit.query(
          `select reservation_state as reservation, refund_state as refund
           from workspace_reservations r join payment_attempts a
             on a.id = r.active_payment_attempt_id where r.id = $1`,
          [reservation.id]
        )
      )[0],
    /** What staff see owed on the booking, and whether it asks for them. */
    owed: async () => {
      const [found] = await Effect.runPromise(
        database.db
          .select({
            email: reservationRecordFactsSelection.restorationEmailOwed,
            invoice: reservationRecordFactsSelection.restorationInvoiceOwed,
            needsAttention: sql<boolean>`${reservationStatusCondition("needs_attention")}`,
          })
          .from(workspaceReservations)
          .where(eq(workspaceReservations.id, reservation.id))
      );
      return found;
    },
    /** Runs one change that can't record that the restoration email was sent. */
    losingEmailRecord: async (change: () => Promise<unknown>) => {
      await kit.query(
        `create function lose_record() returns trigger language plpgsql as
         $$ begin raise exception 'Synthetic lost record'; end $$`
      );
      await kit.query(
        `create trigger lose_record before update on workspace_reservations
         for each row when (old.reservation_state = 'confirmed'
           and old.cancellation_email_sent_at is not null
           and new.cancellation_email_sent_at is null)
         execute function lose_record()`
      );
      await change().finally(() =>
        kit.query("drop function lose_record() cascade")
      );
    },
    /** The provider reports the first restoration email as delivered. */
    reportFirstRestorationDelivered: () => {
      const [{ metadata }] = provider
        .requests()
        .flatMap(({ payload }) => JSON.parse(payload))
        .filter(({ tags: [category] }) => category === restoration);
      return Effect.runPromise(
        dispatchDeliveryReport(
          {
            eventId: deliveryReportEventId(crypto.randomUUID()),
            event: "email.delivered",
            emailId: deliveryReportEmailId(
              EmailDeliveryIdSchema.make(crypto.randomUUID())
            ),
            occurredAt: Temporal.Now.instant(),
            tags: new Map<string, string>([
              ["category", restoration],
              // Resend drops a tag with any other character.
              ...Object.entries<string>(metadata).filter(([, value]) =>
                /^[A-Za-z0-9_-]{1,256}$/.test(value)
              ),
            ]),
            deploymentEnvironment: metadata.deploymentEnvironment,
          },
          [restorationEmailDeliveryReports]
        ).pipe(Effect.provide(database.layer))
      );
    },
    invoiceCount: async () =>
      (
        await kit.query(
          "select id from invoices where workspace_reservation_id = $1",
          [reservation.id]
        )
      ).length,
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

const withoutEmail = { sendRestorationEmail: false };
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

const frozenBuyer: ReservationBillingSelection = {
  purpose: "personal",
  invoice: "requested",
  address: {
    line1: "Synthetic 1",
    city: "Praha",
    postalCode: "100 00",
    country: "CZ",
  },
};

describe.skipIf(!testDatabase)(
  "What the record of a cancellation or restore says, on disposable Postgres",
  () => {
    const withBooking = async (
      options: Parameters<typeof setUp>[0],
      check: (booking: Awaited<ReturnType<typeof setUp>>) => Promise<void>
    ) => {
      const booking = await setUp(options);
      try {
        await check(booking);
      } finally {
        await booking.close();
      }
    };

    test("a cancellation and a restore were made, and a repeat changed nothing", () =>
      withBooking({ invoice: {} }, async (booking) => {
        expect(await booking.recordCancel()).toBe("succeeded");
        expect(await booking.recordCancel()).toBe("replayed");
        expect(await booking.recordRestore()).toBe("succeeded");
        expect(await booking.invoiceCount()).toBe(2);
        expect(await booking.recordRestore()).toBe("replayed");
        expect(await booking.invoiceCount()).toBe(2);
      }));

    test("a cancellation was made while the refund it asks for is still owed", () =>
      withBooking({}, async (booking) => {
        expect(await booking.recordCancel()).toBe("succeeded");
        expect(await booking.stored()).toEqual({
          reservation: "cancelled",
          refund: "required",
        });
      }));

    test("a cancellation another run holds failed, until that run is given up", () =>
      withBooking({}, async (booking) => {
        await booking.claimCancellation(0);
        expect(await booking.recordCancel()).toBe(
          "failed: ReservationAdministrationError"
        );
        await booking.claimCancellation(3600);
        expect(await booking.recordCancel()).toBe("succeeded");
      }));

    test("a change whose emails all failed was still made", () =>
      withBooking({ invoice: {} }, async (booking) => {
        booking.provider.respondWith(() => "refuse");
        expect(await booking.recordCancel()).toBe("succeeded");
        expect(await booking.recordCancel()).toBe("replayed");
        expect(await booking.recordRestore()).toBe("succeeded");
        expect(await booking.recordRestore()).toBe("replayed");
        expect(booking.provider.mailed()).toEqual([]);
      }));

    test("a restoration email that failed stays owed until a repeated restore sends it", () =>
      withBooking({}, async (booking) => {
        await booking.recordCancel();
        booking.provider.respondWith(() => "refuse");
        expect(await booking.restore()).toMatchObject({
          outcome: "restored",
          email: "failed",
        });
        expect(await booking.recordRestore()).toBe(
          "failed: RestorationEmailNotSent"
        );
        // Staff may move the booking before they get to its email.
        booking.moveDay();
        booking.provider.respondWith(() => "accept");
        expect(await booking.recordRestore()).toBe("succeeded");
        expect(await booking.recordRestore()).toBe("replayed");
        expect(booking.provider.mailed()).toHaveLength(2);
        expect(booking.mailedCategories()).toEqual([cancellation, restoration]);
      }));

    test("a restoration email whose record was lost stays owed, and its retry reaches the customer once", () =>
      withBooking({}, async (booking) => {
        await booking.recordCancel();
        await booking.losingEmailRecord(booking.restore);
        expect(await booking.owed()).toMatchObject({ email: true });
        expect(booking.provider.mailed()).toHaveLength(2);

        expect(await booking.recordRestore()).toBe("succeeded");
        expect(await booking.owed()).toMatchObject({ email: false });
        expect(booking.provider.mailed()).toHaveLength(2);
      }));

    test("a delivered restoration email whose record was lost is owed no more", () =>
      withBooking({}, async (booking) => {
        await booking.recordCancel();
        await booking.losingEmailRecord(booking.restore);

        expect(await booking.reportFirstRestorationDelivered()).toEqual({
          status: "processed",
        });
        expect(await booking.owed()).toMatchObject({ email: false });
        expect(await booking.recordRestore()).toBe("replayed");

        // A later restore owes its own email, whatever the first one's report.
        await booking.recordCancel();
        booking.provider.respondWith(() => "refuse");
        await booking.recordRestore();
        expect(await booking.reportFirstRestorationDelivered()).toEqual({
          status: "ignored",
          reason: "restoration_email_not_owed",
        });
        expect(await booking.owed()).toMatchObject({ email: true });
      }));

    test("a failed restoration email and invoice need attention until each is made", () =>
      withBooking({ invoice: {} }, async (booking) => {
        const nothingOwed = {
          email: false,
          invoice: false,
          needsAttention: false,
        };
        expect(await booking.owed()).toEqual(nothingOwed);
        await booking.recordCancel();
        expect(await booking.owed()).toMatchObject({
          email: false,
          invoice: false,
        });
        booking.refuseInDotypos("updateCustomerBillingDetails");
        booking.provider.respondWith(() => "refuse");
        await booking.recordRestore();
        expect(await booking.owed()).toEqual({
          email: true,
          invoice: true,
          needsAttention: true,
        });
        booking.provider.respondWith(() => "accept");
        await booking.recordRestore();
        expect(await booking.owed()).toEqual({
          email: false,
          invoice: true,
          needsAttention: true,
        });
        booking.refuseInDotypos();
        await booking.recordRestore();
        expect(await booking.owed()).toEqual(nothingOwed);
      }));

    test("a restoration email staff decline is owed no more", () =>
      withBooking({}, async (booking) => {
        await booking.recordCancel();
        booking.provider.respondWith(() => "refuse");
        expect(await booking.recordRestore()).toBe("succeeded");
        booking.provider.respondWith(() => "accept");
        // Leaving it out decides nothing, as released `dhw` binaries do.
        expect(await booking.recordRestore(withoutEmail)).toBe("replayed");
        expect(
          await booking.recordRestore({
            ...withoutEmail,
            declineOwedRestorationEmail: true,
          })
        ).toBe("succeeded");
        expect(await booking.recordRestore()).toBe("replayed");
        expect(booking.provider.mailed()).toHaveLength(1);
      }));

    test("a restore without its email owes none, and a new cancellation ends an owed one", () =>
      withBooking({}, async (booking) => {
        await booking.recordCancel();
        expect(await booking.recordRestore(withoutEmail)).toBe("succeeded");
        expect(await booking.recordRestore()).toBe("replayed");
        await booking.recordCancel();
        booking.provider.respondWith(() => "refuse");
        expect(await booking.recordRestore()).toBe("succeeded");
        // Its own email is refused too, so the customer heard of neither.
        expect(await booking.recordCancel()).toBe("succeeded");
        booking.provider.respondWith(() => "accept");
        expect(await booking.restore()).toMatchObject({
          outcome: "restored",
          email: "not_available",
        });
        expect(await booking.recordRestore()).toBe("replayed");
      }));

    test("a repeated restore that sends the owed email was made, though the invoice failed again", () =>
      withBooking({ invoice: {} }, async (booking) => {
        await booking.recordCancel();
        booking.refuseInDotypos("updateCustomerBillingDetails");
        booking.provider.respondWith(() => "refuse");
        await booking.recordRestore();
        booking.provider.respondWith(() => "accept");
        expect(await booking.recordRestore()).toBe("succeeded");
        expect(await booking.recordRestore()).toBe(
          "failed: RestoredInvoiceNotIssued"
        );
      }));

    test("a change Dotypos refused failed, and its retry made it", () =>
      withBooking({}, async (booking) => {
        booking.refuseInDotypos("setReservationStatusIf");
        expect(await booking.recordCancel()).toBe(
          "failed: ReservationAdministrationError"
        );
        booking.refuseInDotypos("restoreCancelledReservation");
        expect(await booking.recordCancel()).toBe("succeeded");
        expect(await booking.recordRestore()).toBe(
          "failed: ReservationAdministrationError"
        );
        booking.refuseInDotypos();
        expect(await booking.recordRestore()).toBe("succeeded");
      }));

    test("a repeated restore follows the invoice the cancellation withheld", () =>
      withBooking({ requested: frozenBuyer }, async (booking) => {
        await booking.recordCancel();
        booking.refuseInDotypos("updateCustomerBillingDetails");
        expect(await booking.recordRestore()).toBe("succeeded");
        expect(await booking.recordRestore()).toBe(
          "failed: RestoredInvoiceNotIssued"
        );
        expect(await booking.invoiceCount()).toBe(0);
        booking.refuseInDotypos();
        booking.provider.respondWith(() => "refuse");
        expect(await booking.recordRestore()).toBe("succeeded");
        expect(await booking.invoiceCount()).toBe(1);
        expect(await booking.recordRestore()).toBe("replayed");
      }));

    describe.each([
      ["post-order", {}],
      ["payment", { billing: frozenBuyer }],
    ] as const)(
      "a repeated restore that owes a %s invoice",
      (origin, invoice) => {
        const restoredWithoutInvoice = (
          check: Parameters<typeof withBooking>[1]
        ) =>
          withBooking({ invoice }, async (booking) => {
            await booking.recordCancel();
            booking.refuseInDotypos("updateCustomerBillingDetails");
            expect(await booking.recordRestore()).toBe("succeeded");
            expect(await booking.invoiceCount()).toBe(1);
            await check(booking);
          });

        test("made it, also when its email failed", () =>
          restoredWithoutInvoice(async (booking) => {
            booking.refuseInDotypos();
            booking.provider.respondWith(() => "refuse");
            expect(await booking.recordRestore()).toBe("succeeded");
            expect(await booking.invoiceCount()).toBe(2);
            expect(await booking.recordRestore()).toBe("replayed");
          }));

        test("follows the invoice when it fails again", () =>
          restoredWithoutInvoice(async (booking) => {
            // The queue takes over an invoice whose buyer was frozen at payment.
            expect(await booking.recordRestore()).toBe(
              origin === "payment"
                ? "pending"
                : "failed: RestoredInvoiceNotIssued"
            );
            booking.stopQueue();
            expect(await booking.recordRestore()).toBe(
              "failed: RestoredInvoiceNotIssued"
            );
            expect(await booking.invoiceCount()).toBe(1);
          }));
      }
    );
  }
);
