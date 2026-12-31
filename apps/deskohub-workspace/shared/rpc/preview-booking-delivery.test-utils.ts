import { expect, spyOn } from "bun:test";
import type { DotyposCustomerId, DotyposTableId } from "@deskohub/dotypos";
import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import type {
  InMemoryDotyposFixture,
  PreviewProviders,
} from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import { Effect } from "effect";
import {
  accountingDocumentSnapshots,
  legalEvidenceEvents,
  mockPaymentSessions,
  orders,
  paymentAttempts,
  webhookEvents,
  workspaceReservations,
} from "@/db/schema";
import {
  readReservationOrderMirror,
  type WorkspacePostgresSuiteDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import type {
  PreviewOpenSpaceBookingResult,
  PreviewTaskQueue,
} from "./preview-booking.postgres.test-utils";
import type { InstalledPair } from "./preview-booking-host.test-utils";
import {
  type IssuedPreviewInvoice,
  type PreviewInvoiceMode,
  verifyIssuedInvoiceState,
  verifyNoAccountingRows,
  verifySimulatedInvoiceEmails,
} from "./preview-booking-invoice.test-utils";
import type { makeGoogleSigner } from "./preview-cache-receiver.test-utils";
import type { BookingQueues } from "./preview-customer-pair.test-utils";

export const verifyPaidBookingState = async (input: {
  readonly database: WorkspacePostgresSuiteDatabase;
  readonly booking: PreviewOpenSpaceBookingResult;
  readonly authorAccountId: CustomerAccountId;
  readonly dotyposCustomerId: DotyposCustomerId;
  readonly tableId: DotyposTableId;
  readonly dotypos: InMemoryDotyposFixture;
}) => {
  const allReservations = await Effect.runPromise(
    input.database.db.select().from(workspaceReservations)
  );
  expect(allReservations).toHaveLength(1);
  const { declinedPaymentId } = input.booking;
  const attemptCount = declinedPaymentId === undefined ? 1 : 2;
  const [reservation] = allReservations;
  if (!reservation) {
    throw new Error("Expected paid workspace reservation row.");
  }
  expect(reservation.id).toBe(input.booking.orderId);
  expect(reservation.reservationState).toBe("held");
  expect(
    reservation.reservationHoldExpiresAt?.equals(input.booking.holdExpiresAt)
  ).toBe(true);
  expect(reservation.paymentState).toBe("paid");
  expect(reservation.fulfillmentState).toBe("not_started");
  expect(reservation.paidAt).not.toBeNull();
  expect(reservation.authorAccountId).toBe(input.authorAccountId);
  expect(reservation.dotyposCustomerId).toBe(input.dotyposCustomerId);
  expect(reservation.dotyposReservationId).not.toBeNull();
  expect(reservation.activePaymentAttemptId).not.toBeNull();

  const allOrders = await Effect.runPromise(
    input.database.db.select({ id: orders.id }).from(orders)
  );
  expect(allOrders).toHaveLength(1);
  const mirror = await readReservationOrderMirror(
    input.database.pool,
    input.booking.orderId
  );
  expect(mirror.order).toEqual(mirror.expected);
  expect(mirror.attemptOrderIds).toEqual(
    Array.from({ length: attemptCount }, () => input.booking.orderId)
  );

  const attempts = await Effect.runPromise(
    input.database.db.select().from(paymentAttempts)
  );
  expect(attempts).toHaveLength(attemptCount);
  const paidAttempt = attempts.find(
    (item) => item.providerOrderId === input.booking.paymentId
  );
  if (!paidAttempt) throw new Error("Expected the paid payment attempt.");
  for (const attempt of attempts) {
    expect(attempt.workspaceReservationId).toBe(input.booking.orderId);
  }
  expect(paidAttempt.provider).toBe("mock");
  expect(paidAttempt.state).toBe("paid");
  expect(paidAttempt.amountValue).toBe(input.booking.expectedPrice.value);
  expect(paidAttempt.amountExponent).toBe(input.booking.expectedPrice.exponent);
  expect(paidAttempt.currency).toBe(input.booking.expectedPrice.currency);
  expect(reservation.activePaymentAttemptId).toBe(paidAttempt.id);

  const mockSessions = await Effect.runPromise(
    input.database.db
      .select({
        paymentId: mockPaymentSessions.paymentId,
        outcome: mockPaymentSessions.outcome,
      })
      .from(mockPaymentSessions)
  );
  expect(mockSessions).toHaveLength(attemptCount);
  if (declinedPaymentId !== undefined) {
    const declined = attempts.find(
      (item) => item.providerOrderId === declinedPaymentId
    );
    if (!declined || declined === paidAttempt)
      throw new Error("Expected a distinct declined attempt.");
    expect(declined.provider).toBe("mock");
    expect(declined.state).toBe("failed");
    expect(declined.failureCode).toBe("mock_payment_failed");
    expect(
      mockSessions.find((s) => s.paymentId === declinedPaymentId)?.outcome
    ).toBe("declined");
  }
  expect(
    mockSessions.find((s) => s.paymentId === input.booking.paymentId)?.outcome
  ).toBe("approved");

  const webhooks = await Effect.runPromise(
    input.database.db
      .select({
        eventId: webhookEvents.eventId,
        paymentId: webhookEvents.providerOrderId,
        provider: webhookEvents.provider,
        state: webhookEvents.state,
      })
      .from(webhookEvents)
  );
  expect(webhooks).toHaveLength(attemptCount);
  const expectedWebhook = (paymentId: string, eventId: string) => ({
    eventId,
    paymentId,
    provider: "mock" as const,
    state: "processed" as const,
  });
  const { paymentId, runId } = input.booking;
  expect(webhooks).toContainEqual(
    expectedWebhook(paymentId, `preview-booking-${runId}`)
  );
  if (declinedPaymentId !== undefined) {
    expect(webhooks).toContainEqual(
      expectedWebhook(declinedPaymentId, `preview-booking-declined-${runId}`)
    );
  }

  const evidence = await Effect.runPromise(
    input.database.db
      .select({ orderId: legalEvidenceEvents.workspaceReservationId })
      .from(legalEvidenceEvents)
  );
  expect(
    evidence.filter((event) => event.orderId === input.booking.orderId).length
  ).toBeGreaterThanOrEqual(attemptCount * 2);

  const snapshots = await Effect.runPromise(
    input.database.db
      .select({
        paymentAttemptId: accountingDocumentSnapshots.paymentAttemptId,
      })
      .from(accountingDocumentSnapshots)
  );
  expect(snapshots).toHaveLength(attemptCount);
  expect(
    new Set(snapshots.map((snapshot) => snapshot.paymentAttemptId))
  ).toEqual(new Set(attempts.map(({ id }) => id)));

  await verifyNoAccountingRows(input.database);

  expect(input.dotypos.reservations.size).toBe(1);
  const dotyposReservation = reservation.dotyposReservationId
    ? input.dotypos.reservations.get(reservation.dotyposReservationId)
    : undefined;
  expect(dotyposReservation?.status).toBe("NEW");
  expect(dotyposReservation?._customerId).toBe(input.dotyposCustomerId);
  expect(dotyposReservation?._tableId).toBe(input.tableId);
  expect(dotyposReservation?.seats).toBe("1");

  return {
    orderId: input.booking.orderId,
    paidAttemptId: paidAttempt.id,
    dotyposCustomerId: input.dotyposCustomerId,
    dotyposReservationId: reservation.dotyposReservationId,
    expectedPrice: input.booking.expectedPrice,
    holdExpiresAt: input.booking.holdExpiresAt,
    holdCleanupTask: input.booking.holdCleanupTask,
    holdCleanupScheduleTime: input.booking.holdCleanupScheduleTime,
    paidFulfillmentTask: input.booking.paidFulfillmentTask,
    dotypos: input.dotypos,
  };
};

export type InstalledCallback = {
  readonly signer: Awaited<ReturnType<typeof makeGoogleSigner>>;
  readonly send: (request: Request) => Promise<Response>;
};

type PaidBooking = Awaited<ReturnType<typeof verifyPaidBookingState>>;
type QueuedTask = PreviewOpenSpaceBookingResult["paidFulfillmentTask"];

/** Lets a shutdown journey run its controllers between the deliveries. */
export interface BookingDrain {
  readonly queues: BookingQueues;
  /** Book only after the workers are ready. Stop admission before delivery. */
  readonly book: () => Promise<{
    paid: PaidBooking;
    close: () => Promise<void>;
  }>;
  /** The worker acknowledged `task` after queueing `next`. */
  readonly settled: (task: QueuedTask, next?: QueuedTask) => Promise<void>;
}

// The booking comes from the real API. Each delivery uses a worker booted
// from its own installed revision. Only external side effects are simulated.
export async function fulfillPaidBooking(
  pair: InstalledPair,
  pending: PaidBooking | BookingDrain,
  database: WorkspacePostgresSuiteDatabase,
  origin: string,
  otherOrigin: string,
  recipient: string,
  receiver: InstalledCallback,
  providers: { first: PreviewProviders; second: PreviewProviders },
  invoiceOptions?: {
    readonly mode: PreviewInvoiceMode;
    readonly locale: SupportedLocale;
    readonly buyerName: string;
    readonly expectedPrice: Money;
  }
): Promise<{
  readonly invoice?: IssuedPreviewInvoice;
  readonly orderId: string;
}> {
  const drain = "book" in pending ? pending : undefined;
  let expectedOrderId: string | undefined;
  const invoiceMode = invoiceOptions?.mode ?? "none";
  const invoiceLocale = invoiceOptions?.locale ?? "en-US";
  const buyerName = invoiceOptions?.buyerName ?? "Synthetic Coworker";
  const { taskWorker } = await import(
    new URL(
      "../../../deskohub-workspace-api/src/preview-task-worker.test-utils.mjs",
      import.meta.url
    ).href
  );
  const { syntheticFrontend } = await import(
    new URL(
      "../../../deskohub-workspace-api/src/preview-installed-worker.test-utils.mjs",
      import.meta.url
    ).href
  );
  const { bookingWorkers } = await import(
    new URL(
      "../../../deskohub-workspace-api/src/preview-booking-worker.test-utils.ts",
      import.meta.url
    ).href
  );
  const {
    processor,
    messages,
    invoiceEmails,
    getNonInvoicePdfAttachments,
    reservationHoldCleanup,
    completed,
  }: ReturnType<
    typeof import("../../../deskohub-workspace-api/src/preview-booking-worker.test-utils").bookingWorkers
  > = bookingWorkers({
    // Email assertions need the actual order ID, which is not yet allocated
    // when the queue consumers start.
    get orderId() {
      if (!expectedOrderId) throw new Error("Email before checkout");
      return expectedOrderId;
    },
    origin,
    sibling: otherOrigin,
    recipient,
  });
  const { signer, send } = receiver;
  await using lifetime = new AsyncDisposableStack();
  const sibling = await taskWorker(
    pair.mock,
    pair.second.options,
    signer,
    syntheticFrontend,
    pair.secondVersion,
    {
      paidFulfillment: processor,
      reservationHoldCleanup,
      external: { ...providers.second, paymentFinalization: "mock" },
    }
  );
  try {
    const worker = await taskWorker(
      pair.mock,
      pair.first.options,
      signer,
      () => ({
        receive: (request: Request) => Effect.promise(() => send(request)),
      }),
      pair.firstVersion,
      {
        paidFulfillment: processor,
        reservationHoldCleanup,
        queues: drain?.queues,
        external: { ...providers.first, paymentFinalization: "mock" },
      }
    );
    try {
      const current = async () => {
        const rows = await Effect.runPromise(
          database.db
            .select({
              id: workspaceReservations.id,
              reservation: workspaceReservations.reservationState,
              fulfillment: workspaceReservations.fulfillmentState,
              payment: workspaceReservations.paymentState,
              fulfilledAt: workspaceReservations.fulfilledAt,
            })
            .from(workspaceReservations)
        );
        expect(rows).toHaveLength(1);
        const [row] = rows;
        expect(row?.id).toBe(booking.orderId);
        if (!row) throw new Error("Missing cowork reservation.");
        return row;
      };
      // A consumer can only start while its preview is published.
      const disabled = await taskWorker(
        pair.mock,
        pair.first.options,
        signer,
        syntheticFrontend,
        pair.firstVersion,
        {
          paidFulfillment: processor,
          reservationHoldCleanup,
          external: providers.first,
        }
      );
      lifetime.defer(() => disabled.dispose());
      const { paid: booking, close } =
        "book" in pending
          ? await pending.book()
          : { paid: pending, close: undefined };
      expectedOrderId = booking.orderId;
      const paid = booking.paidFulfillmentTask;
      const before = await current();
      expect(await worker.health()).toBe(200);
      expect(await sibling.health()).toBe(200);
      expect(worker.listener).not.toBe(sibling.listener);
      expect(new URL(worker.listener).hostname).toBe("127.0.0.1");
      expect(new URL(sibling.listener).hostname).toBe("127.0.0.1");
      await close?.();
      expect(await current()).toEqual(before);
      expect(await sibling.deliver(paid)).toBe(503);
      expect(await current()).toEqual(before);
      expect(messages).toHaveLength(0);
      await verifyNoAccountingRows(database);
      const beforeCustomer = booking.dotypos.customers.get(
        booking.dotyposCustomerId
      );
      if (!beforeCustomer) {
        throw new Error("Expected synthetic Dotypos customer before delivery.");
      }
      const beforeContact = {
        firstName: beforeCustomer.firstName,
        lastName: beforeCustomer.lastName,
        email: beforeCustomer.email,
        phone: beforeCustomer.phone,
      };
      expect(await worker.deliver(paid)).toBe(200);
      const afterCustomer = booking.dotypos.customers.get(
        booking.dotyposCustomerId
      );
      expect({
        firstName: afterCustomer?.firstName,
        lastName: afterCustomer?.lastName,
        email: afterCustomer?.email,
        phone: afterCustomer?.phone,
      }).toEqual(beforeContact);
      const after = await current();
      expect(after.reservation).toBe("confirmed");
      expect(after.payment).toBe("paid");
      expect(after.fulfillment).toBe("fulfilled");
      expect(after.fulfilledAt).not.toBeNull();
      if (!booking.dotyposReservationId)
        throw new Error("Expected held reservation.");
      expect(
        booking.dotypos.reservations.get(booking.dotyposReservationId)?.status
      ).toBe("CONFIRMED");
      expect(messages.filter((m) => m.ownReservation)).toEqual([
        { ownReservation: true, foreign: false },
      ]);
      expect(messages).not.toContainEqual(
        expect.objectContaining({ foreign: true })
      );
      expect(getNonInvoicePdfAttachments()).toBe(0);
      const issuedInvoice = await verifyIssuedInvoiceState({
        mode: invoiceMode,
        database,
        orderId: booking.orderId,
        paidAttemptId: booking.paidAttemptId,
        dotyposCustomerId: booking.dotyposCustomerId,
        dotypos: booking.dotypos,
        buyerName,
      });
      await verifySimulatedInvoiceEmails({
        mode: invoiceMode,
        locale: invoiceLocale,
        invoice: issuedInvoice,
        invoiceEmails,
        expectedPrice: invoiceOptions?.expectedPrice ?? booking.expectedPrice,
        buyerName,
      });
      const callback = worker.take("workspace-cache-invalidation");
      await drain?.settled(paid, callback);
      expect(await sibling.deliver(callback)).toBe(503);
      expect(await worker.deliver(callback)).toBe(204);
      await drain?.settled(callback);
      // Delivery must expire the installed frontend, never the isolated
      // fallback receiver in the worker fixture.
      expect(worker.expired).toEqual([]);
      const sent = messages.length;
      const sentInvoices = invoiceEmails.length;
      expect(await worker.deliver(paid)).toBe(200);
      expect(worker.pending).toHaveLength(0);
      expect(messages).toHaveLength(sent);
      expect(invoiceEmails).toHaveLength(sentInvoices);
      expect(getNonInvoicePdfAttachments()).toBe(0);
      const afterDuplicate = await verifyIssuedInvoiceState({
        mode: invoiceMode,
        database,
        orderId: booking.orderId,
        paidAttemptId: booking.paidAttemptId,
        dotyposCustomerId: booking.dotyposCustomerId,
        dotypos: booking.dotypos,
        buyerName,
      });
      expect(afterDuplicate).toEqual(issuedInvoice);

      // The API scheduled cleanup before checkout. The task is still due,
      // but it must leave the paid order and Dotypos reservation alone.
      const clock = spyOn(Temporal.Now, "instant").mockReturnValue(
        booking.holdCleanupScheduleTime.add({ seconds: 1 })
      );
      try {
        // Correct queue and signer, but this consumer cannot build its payment
        // verifier. Request a retry without touching the reservation.
        expect(await disabled.deliver(booking.holdCleanupTask)).toBe(500);
        expect(disabled.pending).toHaveLength(0);
        expect(completed).toHaveLength(0);
        expect(await sibling.deliver(booking.holdCleanupTask)).toBe(503);
        expect(completed).toEqual([]);
        expect(await worker.deliver(booking.holdCleanupTask)).toBe(200);
        expect(completed).toEqual([
          {
            orderId: booking.orderId,
            deadline: booking.holdExpiresAt.toString(),
            outcome: "not_due",
          },
        ]);
      } finally {
        clock.mockRestore();
      }
      await drain?.settled(booking.holdCleanupTask);
      expect(
        booking.dotypos.reservations.get(booking.dotyposReservationId)?.status
      ).toBe("CONFIRMED");
      expect(await current()).toEqual(after);
      expect(messages).toHaveLength(sent);
      expect(worker.pending).toHaveLength(0);
      expect(sibling.pending).toHaveLength(0);
      expect(sibling.deliveries).toHaveLength(0);
      expect(sibling.expired).toEqual([]);
      return {
        orderId: booking.orderId,
        ...(issuedInvoice && { invoice: issuedInvoice }),
      };
    } finally {
      await worker.dispose();
    }
  } finally {
    await sibling.dispose();
  }
}

export const verifySiblingUntouched = async (input: {
  readonly database: WorkspacePostgresSuiteDatabase;
  readonly dotypos: InMemoryDotyposFixture;
  readonly tasks: PreviewTaskQueue;
}) => {
  expect(
    await Effect.runPromise(
      input.database.db
        .select({ id: workspaceReservations.id })
        .from(workspaceReservations)
    )
  ).toEqual([]);
  expect(
    await Effect.runPromise(
      input.database.db.select({ id: orders.id }).from(orders)
    )
  ).toEqual([]);
  expect(
    await Effect.runPromise(
      input.database.db.select({ id: paymentAttempts.id }).from(paymentAttempts)
    )
  ).toEqual([]);
  expect(
    await Effect.runPromise(
      input.database.db
        .select({ paymentId: mockPaymentSessions.paymentId })
        .from(mockPaymentSessions)
    )
  ).toEqual([]);
  expect(
    await Effect.runPromise(
      input.database.db.select({ id: webhookEvents.id }).from(webhookEvents)
    )
  ).toEqual([]);
  expect(
    await Effect.runPromise(
      input.database.db
        .select({
          paymentAttemptId: accountingDocumentSnapshots.paymentAttemptId,
        })
        .from(accountingDocumentSnapshots)
    )
  ).toEqual([]);
  await verifyNoAccountingRows(input.database);
  expect(input.dotypos.reservations.size).toBe(0);
  expect(input.tasks.submitted).toEqual([]);
  expect(input.tasks.tokens).toEqual([]);
};
