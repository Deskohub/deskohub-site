import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import { DotyposService } from "@deskohub/dotypos";
import {
  EmailConfigTag,
  EmailServiceTag,
} from "@deskohub/email/backend/service";
import {
  type EmailProviderFakeResponse,
  makeEmailProviderFake,
} from "@deskohub/email/testing";
import { testEmailAddress } from "@deskohub/test-email";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Effect, Layer, ManagedRuntime } from "effect";
import { InvoiceAdministrationService } from "@/features/accounting/admin/invoice-administration.service";
import { ManualInvoiceCreationRequests } from "@/features/accounting/admin/manual-invoice-creation-requests.service";
import { ReservationAdministrationService } from "@/features/administration/reservation-administration.service";
import {
  createReservationAccessCookieCapability,
  sealReservationAccessCookie,
} from "@/features/reservation/backend/reservation-access-cookie";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { InvoiceCancellationService } from "./invoice-cancellation.service";
import { makeInvoiceCancellationTestKit } from "./invoice-cancellation.test-utils";
import { InvoiceCancellationNotices } from "./invoice-cancellation-notices";
import { InvoiceEmailDeliveryService } from "./invoice-email-delivery.service";
import { ReservationInvoiceService } from "./reservation-invoice.service";

const testDatabase = await createWorkspacePostgresSuiteDatabase(
  "invoice_email_resends"
);
afterAll(() => testDatabase?.close());

/**
 * One paid booking whose invoice is issued, emailed, resent by its customer
 * and retried by staff through the real services and ledger. The email
 * provider remembers each key as Resend does within 24 hours: an identical
 * repeat answers as accepted without mailing, and changed content is refused.
 */
const setUp = async () => {
  const kit = makeInvoiceCancellationTestKit(requireTestDatabase(testDatabase));
  const { reservation } = await kit.createPaidReservation({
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
  });
  await kit.query(
    "update workspace_reservations set reservation_purpose = 'personal' where id = $1",
    [reservation.id]
  );
  const accessCookie = await Effect.runPromise(
    createReservationAccessCookieCapability({
      orderId: reservation.id,
      locale: "en-US",
    }).pipe(
      Effect.flatMap((capability) =>
        sealReservationAccessCookie({ orderId: reservation.id, capability })
      )
    )
  );

  const provider = makeEmailProviderFake();
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      ReservationInvoiceService.Default,
      InvoiceAdministrationService.Default
    ).pipe(
      Layer.provide(InvoiceEmailDeliveryService.Default),
      Layer.provide(InvoiceCancellationNotices.Default),
      Layer.provide(EmailServiceTag.Default),
      Layer.provide(
        Layer.mergeAll(
          provider.layer,
          Layer.succeed(EmailConfigTag, {
            defaultFrom: { email: testEmailAddress("workspace") },
          }),
          Layer.mock(DotyposService, {
            updateCustomerBillingDetails: () => Effect.void,
          }),
          Layer.mock(InvoiceCancellationService, {}),
          Layer.mock(ManualInvoiceCreationRequests, {}),
          Layer.mock(ReservationAdministrationService, {})
        )
      ),
      Layer.provide(WorkspaceReservationRepository.Default),
      Layer.provide(kit.layer())
    )
  );

  /** Fulfills the booking's invoice, as the queue does on every delivery. */
  const fulfill = () =>
    runtime.runPromise(
      Effect.flatMap(ReservationInvoiceService, (service) =>
        service.issueAfterFulfillment({ reservationId: reservation.id })
      )
    );
  const customerResend = Effect.flatMap(ReservationInvoiceService, (service) =>
    service.resendPostOrderInvoice({
      orderId: reservation.id,
      locale: "en-US",
      accessCookie,
    })
  );
  const staffRetry = async () => {
    const [invoice] = await kit.query<{ id: string }>(
      "select id from invoices where workspace_reservation_id = $1",
      [reservation.id]
    );
    const { id } = requireValue(invoice, "Expected an issued invoice");
    return runtime.runPromise(
      Effect.flatMap(InvoiceAdministrationService, (service) =>
        service.retry(id)
      )
    );
  };
  /** Changes the stored customer delivery. */
  const updateDelivery = (assignments: string) =>
    kit.query(
      `update invoice_email_deliveries set ${assignments}
       where audience = 'customer' and invoice_id in
         (select id from invoices where workspace_reservation_id = $1)`,
      [reservation.id]
    );

  return {
    provider,
    fulfill,
    staffRetry,
    updateDelivery,
    customerResend: () => runtime.runPromise(customerResend),
    /** The customer's resend whose worker dies once the provider has it. */
    customerResendThatDies: () => {
      const abort = new AbortController();
      const reached = provider.nextRequest();
      const sending = runtime
        .runPromise(customerResend, { signal: abort.signal })
        .catch(() => undefined);
      return reached.then(() => {
        abort.abort();
        return sending;
      });
    },
    /** Answers the customer's next emails; the internal copy always goes out. */
    answerCustomerEmails: (response: EmailProviderFakeResponse) =>
      provider.respondWith((key) =>
        key.startsWith("workspace-invoice-customer") ? response : "accept"
      ),
    /** How many invoice emails reached the customer's address. */
    received: () =>
      provider
        .mailed()
        .filter(
          (email) =>
            email === testEmailAddress("invoice-cancellation-reservation")
        ).length,
    expireClaim: () =>
      updateDelivery("updated_at = updated_at - interval '90 seconds'"),
    delivery: async () => {
      const [delivery] = await kit.query<{
        state: string;
        provider_delivery_id: string | null;
      }>(
        `select d.state, d.provider_delivery_id
         from invoice_email_deliveries d join invoices i on i.id = d.invoice_id
         where d.audience = 'customer' and i.workspace_reservation_id = $1`,
        [reservation.id]
      );
      return requireValue(delivery, "Expected a customer delivery");
    },
    close: () => runtime.dispose(),
  };
};

type Booking = Awaited<ReturnType<typeof setUp>>;

const withBooking =
  (check: (booking: Booking) => Promise<void>) => async () => {
    const booking = await setUp();
    try {
      await check(booking);
    } finally {
      await booking.close();
    }
  };

/** Everything that sends an email the customer is still owed. */
const continuations = [
  ["staff retry", (booking: Booking) => booking.staffRetry()],
  ["another customer click", (booking: Booking) => booking.customerResend()],
  ["a queue redelivery", (booking: Booking) => booking.fulfill()],
] as const;

describe.skipIf(!testDatabase)("Invoice resends on disposable Postgres", () => {
  describe.each(continuations)("%s", (_, sendAgain) => {
    test.each([
      ["within a day", () => {}],
      [
        "a day later",
        (booking: Booking) => {
          booking.provider.expireKeys();
        },
      ],
    ] as const)("mails a resend the provider refused, %s", (_when, passTime) =>
      withBooking(async (booking) => {
        await booking.fulfill();
        const original = await booking.delivery();
        booking.answerCustomerEmails("unavailable");
        await expect(booking.customerResend()).rejects.toBeDefined();
        expect(await booking.delivery()).toMatchObject({ state: "failed" });
        expect(booking.received()).toBe(1);

        passTime(booking);
        booking.answerCustomerEmails("accept");
        await sendAgain(booking);

        expect(booking.received()).toBe(2);
        const resent = await booking.delivery();
        expect(resent.state).toBe("accepted");
        expect(resent.provider_delivery_id).not.toBe(
          original.provider_delivery_id
        );
      })()
    );

    test(
      "mails no second copy of a resend whose answer was lost",
      withBooking(async (booking) => {
        await booking.fulfill();
        booking.answerCustomerEmails("accept-lost");
        await expect(booking.customerResend()).rejects.toBeDefined();
        expect(booking.received()).toBe(2);

        await sendAgain(booking);

        expect(booking.received()).toBe(2);
        expect(await booking.delivery()).toMatchObject({ state: "accepted" });
      })
    );

    test(
      "mails no second copy of a resend whose worker died",
      withBooking(async (booking) => {
        await booking.fulfill();
        booking.answerCustomerEmails("accept-hang");
        await booking.customerResendThatDies();
        await booking.expireClaim();

        await sendAgain(booking);

        expect(booking.received()).toBe(2);
        expect(await booking.delivery()).toMatchObject({ state: "accepted" });
      })
    );

    test(
      "mails the resend when the original's answer was lost",
      withBooking(async (booking) => {
        booking.answerCustomerEmails("accept-lost");
        await expect(booking.fulfill()).rejects.toBeDefined();
        booking.answerCustomerEmails("unavailable");
        await expect(booking.customerResend()).rejects.toBeDefined();
        expect(booking.received()).toBe(1);

        booking.answerCustomerEmails("accept");
        await sendAgain(booking);

        expect(booking.received()).toBe(2);
        expect(await booking.delivery()).toMatchObject({ state: "accepted" });
      })
    );
  });

  test(
    "mails each resend of one day once, however many attempts it took",
    withBooking(async (booking) => {
      await booking.fulfill();
      for (let resend = 1; resend <= 3; resend++) {
        booking.answerCustomerEmails("unavailable");
        await expect(booking.customerResend()).rejects.toBeDefined();
        await expect(booking.staffRetry()).rejects.toBeDefined();
        expect(booking.received()).toBe(resend);

        booking.answerCustomerEmails("accept");
        expect(await booking.staffRetry()).toMatchObject({
          changed: true,
          needsAttention: false,
        });
        expect(booking.received()).toBe(resend + 1);
      }
    })
  );

  test(
    "mails one email for requests made at once and none for later retries",
    withBooking(async (booking) => {
      await booking.fulfill();
      booking.answerCustomerEmails("unavailable");
      await expect(booking.customerResend()).rejects.toBeDefined();
      booking.answerCustomerEmails("accept");

      const outcomes = await Promise.allSettled([
        booking.staffRetry(),
        booking.staffRetry(),
        booking.fulfill(),
        booking.fulfill(),
      ]);
      expect(outcomes.some(({ status }) => status === "fulfilled")).toBe(true);
      await booking.fulfill();
      expect(await booking.staffRetry()).toMatchObject({ changed: false });

      expect(booking.received()).toBe(2);
    })
  );

  test(
    "mails one resend for clicks made at once",
    withBooking(async (booking) => {
      await booking.fulfill();
      // The first click's email waits until the others were answered.
      const others = Promise.withResolvers<void>();
      booking.provider.beforeEachRequest(() => others.promise);
      const clicks = Array.from({ length: 4 }, () => booking.customerResend());
      let refused = 0;
      const settled = clicks.map((click) =>
        click.catch(() => {
          refused += 1;
          if (refused === clicks.length - 1) others.resolve();
        })
      );
      await Promise.all(settled);

      expect(refused).toBe(3);
      expect(booking.received()).toBe(2);
    })
  );

  test(
    "never records a resend as sent because the original was accepted late",
    withBooking(async (booking) => {
      booking.provider.beforeEachRequest(async () => {
        booking.provider.beforeEachRequest(() => Promise.resolve());
        // The original's sender stalls past its lease; the customer asks.
        await booking.expireClaim();
        booking.answerCustomerEmails("unavailable");
        await expect(booking.customerResend()).rejects.toBeDefined();
        booking.answerCustomerEmails("accept");
      });
      await booking.fulfill();

      expect(booking.received()).toBe(1);
      expect(await booking.delivery()).toMatchObject({ state: "failed" });

      await booking.staffRetry();
      expect(booking.received()).toBe(2);
      expect(await booking.delivery()).toMatchObject({ state: "accepted" });
    })
  );

  describe("an original whose sender stalls past its lease", () => {
    /** Runs `meanwhile` while the first sender waits for the provider. */
    const stallOriginal = (
      booking: Booking,
      meanwhile: () => Promise<void>
    ) => {
      booking.provider.beforeEachRequest(async () => {
        booking.provider.beforeEachRequest(() => Promise.resolve());
        await booking.expireClaim();
        booking.answerCustomerEmails("unavailable");
        await meanwhile();
        booking.answerCustomerEmails("accept");
      });
      return booking.fulfill();
    };

    test(
      "is settled by its late acceptance and never mailed again",
      withBooking(async (booking) => {
        await stallOriginal(booking, async () => {
          await expect(booking.staffRetry()).rejects.toBeDefined();
          await expect(booking.staffRetry()).rejects.toBeDefined();
        });

        expect(await booking.delivery()).toMatchObject({ state: "accepted" });
        // Settled, so even a provider that forgot the key gets no request.
        booking.provider.expireKeys();
        expect(await booking.staffRetry()).toMatchObject({ changed: false });
        await booking.fulfill();
        expect(booking.received()).toBe(1);

        await booking.customerResend();
        expect(booking.received()).toBe(2);
      })
    );
  });

  describe("a new invoice's first email", () => {
    test(
      "is mailed once, however often the queue delivers it",
      withBooking(async (booking) => {
        await Promise.allSettled([
          booking.fulfill(),
          booking.fulfill(),
          booking.fulfill(),
        ]);
        // Settled, so even a provider that forgot the key gets no request.
        booking.provider.expireKeys();
        await booking.fulfill();
        expect(await booking.staffRetry()).toMatchObject({ changed: false });

        expect(booking.received()).toBe(1);
        expect(await booking.delivery()).toMatchObject({ state: "accepted" });
      })
    );

    test.each([
      ["refused", "unavailable"],
      ["mailed without an answer", "accept-lost"],
    ] as const)("is mailed once when the provider %s it first", (_, response) =>
      withBooking(async (booking) => {
        booking.answerCustomerEmails(response);
        await expect(booking.fulfill()).rejects.toBeDefined();

        booking.answerCustomerEmails("accept");
        await booking.fulfill();
        await booking.staffRetry();

        expect(booking.received()).toBe(1);
        expect(await booking.delivery()).toMatchObject({ state: "accepted" });
      })()
    );
  });

  // Rows as the previous release left them: it recorded no resend, and its
  // retries took the next attempt number and the original email's key.
  describe("deliveries the previous release left waiting", () => {
    test.each(continuations)("%s mails a refused resend once", (_, sendAgain) =>
      withBooking(async (booking) => {
        await booking.fulfill();
        booking.answerCustomerEmails("unavailable");
        await expect(booking.customerResend()).rejects.toBeDefined();
        await booking.updateDelivery("failure_code = 'email_send_failed'");

        booking.answerCustomerEmails("accept");
        await sendAgain(booking);

        expect(booking.received()).toBe(2);
        expect(await booking.delivery()).toMatchObject({ state: "accepted" });
      })()
    );

    test.each([
      ["failed", "failure_code = 'email_send_failed'"],
      [
        "was abandoned",
        "failure_code = null, state = 'processing', updated_at = now() - interval '90 seconds'",
      ],
    ])(
      "a resend the provider accepted before it %s is not mailed again",
      (_, leftover) =>
        withBooking(async (booking) => {
          await booking.fulfill();
          booking.answerCustomerEmails("accept-lost");
          await expect(booking.customerResend()).rejects.toBeDefined();
          await booking.updateDelivery(leftover);

          await booking.staffRetry();

          expect(booking.received()).toBe(2);
          expect(await booking.delivery()).toMatchObject({ state: "accepted" });
        })()
    );

    /** The previous release's failed staff retry of a failed resend. */
    const failedRetry =
      "failure_code = 'email_send_failed', provider_delivery_id = null, attempt_count = attempt_count + 1";

    test(
      "a refused resend that staff also retried in vain is mailed once",
      withBooking(async (booking) => {
        await booking.fulfill();
        booking.answerCustomerEmails("unavailable");
        await expect(booking.customerResend()).rejects.toBeDefined();
        await booking.updateDelivery(failedRetry);

        booking.answerCustomerEmails("accept");
        await booking.staffRetry();

        expect(booking.received()).toBe(2);
        expect(await booking.delivery()).toMatchObject({ state: "accepted" });
      })
    );

    // The row can't say which number the mailed resend had. A second copy is
    // accepted here, so that "accepted" always means an email went out.
    test(
      "a mailed resend that staff retried in vain is mailed again, not only recorded",
      withBooking(async (booking) => {
        await booking.fulfill();
        booking.answerCustomerEmails("accept-lost");
        await expect(booking.customerResend()).rejects.toBeDefined();
        await booking.updateDelivery(failedRetry);
        expect(booking.received()).toBe(2);

        booking.answerCustomerEmails("accept");
        await booking.staffRetry();

        expect(booking.received()).toBe(3);
        expect(await booking.delivery()).toMatchObject({ state: "accepted" });
      })
    );

    // Attempt 2 was a refused click and attempt 3 a failed staff retry, which
    // cleared the provider ID. Attempt 4 was a click that was mailed, though
    // its answer was lost.
    test(
      "every later click is mailed after a click that followed a failed retry",
      withBooking(async (booking) => {
        await booking.fulfill();
        booking.answerCustomerEmails("unavailable");
        await expect(booking.customerResend()).rejects.toBeDefined();
        await booking.updateDelivery("attempt_count = 4");
        booking.answerCustomerEmails("accept-lost");
        await expect(booking.customerResend()).rejects.toBeDefined();
        await booking.updateDelivery(
          "failure_code = 'email_send_failed', provider_delivery_id = null"
        );
        expect(booking.received()).toBe(2);

        booking.answerCustomerEmails("accept");
        await booking.customerResend();
        const settled = booking.received();
        for (let click = 1; click <= 3; click++) {
          await booking.customerResend();
          expect(booking.received()).toBe(settled + click);
        }
      })
    );

    // The provider still knows the original's key, so a retry under it would
    // be answered as accepted without mailing the resend.
    test.each([
      [
        "the previous release left",
        "failure_code = 'email_send_failed', attempt_count = 2",
      ],
      ["an old server's failed retry left unmarked", failedRetry],
    ])(
      "a refused resend %s is mailed when the original's answer was lost",
      (_, leftover) =>
        withBooking(async (booking) => {
          booking.answerCustomerEmails("accept-lost");
          await expect(booking.fulfill()).rejects.toBeDefined();
          booking.answerCustomerEmails("unavailable");
          await expect(booking.customerResend()).rejects.toBeDefined();
          await booking.updateDelivery(leftover);
          expect(booking.received()).toBe(1);

          booking.answerCustomerEmails("accept");
          await booking.staffRetry();

          expect(booking.received()).toBe(2);
          expect(await booking.delivery()).toMatchObject({ state: "accepted" });
        })()
    );

    // The row can't say that no resend was asked for, so a mailed original
    // costs one second copy.
    test.each([
      ["refused", "unavailable", 1],
      ["mailed without an answer", "accept-lost", 2],
    ] as const)(
      "an original the provider %s is mailed by the next retry, then settled",
      (_, response, received) =>
        withBooking(async (booking) => {
          booking.answerCustomerEmails(response);
          await expect(booking.fulfill()).rejects.toBeDefined();
          await booking.updateDelivery("failure_code = 'email_send_failed'");

          booking.answerCustomerEmails("accept");
          await booking.staffRetry();
          await booking.fulfill();

          expect(booking.received()).toBe(received);
          expect(await booking.delivery()).toMatchObject({ state: "accepted" });
        })()
    );
  });
});
