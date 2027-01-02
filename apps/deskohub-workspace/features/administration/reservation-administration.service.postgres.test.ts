import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, mock, test } from "bun:test";
import assert from "node:assert/strict";
import {
  DotyposReservationIdSchema,
  DotyposReservationSchema,
  DotyposService,
  DotyposUnavailable,
  DotyposUncertain,
} from "@deskohub/dotypos";
import { type EmailDeliveryId, EmailDeliveryIdSchema } from "@deskohub/email";
import { NexiOrderIdSchema } from "@deskohub/nexi";
import { getReservationFactsVersion } from "@deskohub/workspace-backend/features/administration/reservation-facts-version";
import { unpaidOutcomeColumns } from "@deskohub/workspace-backend/features/checkout/backend/payment/unpaid-outcome";
import { readReservationPaymentFacts } from "@deskohub/workspace-backend/features/reservation/backend/reservation-payment-facts";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { eq } from "drizzle-orm";
import { Effect, Layer, Result, Schema } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import {
  latePaymentRecoveries,
  paymentAttempts,
  type ReservationCancellationCause,
  workspaceReservations,
} from "@/db/schema";
import {
  CustomerEmailLocaleService,
  ReservationAuthorDirectory,
} from "@/features/account";
import { accountingSnapshotKeyIdSchema } from "@/features/accounting/accounting-document-snapshot";
import { InvoiceAdministrationService } from "@/features/accounting/admin/invoice-administration.service";
import { ManualInvoiceCreationRequests } from "@/features/accounting/admin/manual-invoice-creation-requests.service";
import { AccountingSnapshotKeyError } from "@/features/accounting/backend/accounting-snapshot-key.service";
import { InvoiceRepository } from "@/features/accounting/backend/invoice.repository";
import { InvoiceCancellationService } from "@/features/accounting/backend/invoice-cancellation.service";
import { makeInvoiceCancellationTestKit } from "@/features/accounting/backend/invoice-cancellation.test-utils";
import { InvoiceCancellationNotices } from "@/features/accounting/backend/invoice-cancellation-notices";
import { InvoiceEmailDeliveryService } from "@/features/accounting/backend/invoice-email-delivery.service";
import { ReservationInvoiceService } from "@/features/accounting/backend/reservation-invoice.service";
import {
  type AdministrationVerdict,
  CurrentAdministrationAction,
} from "@/features/admin-cli/administration-action";
import { recordCheckoutAnalytics } from "@/features/checkout/backend/analytics/checkout-analytics.service.mock";
import { FulfillmentLedger } from "@/features/checkout/backend/fulfillment/fulfillment-ledger.repository";
import { PaidFulfillmentQueueService } from "@/features/checkout/backend/fulfillment/paid-fulfillment-queue.service";
import { ReservationFulfillment } from "@/features/checkout/backend/fulfillment/reservation-fulfillment.service";
import { WorkspaceReservationEmailService } from "@/features/checkout/backend/fulfillment/workspace-reservation-email.service";
import { FioPaymentSettlementRepository } from "@/features/checkout/backend/repositories/fio-payment-settlement.repository";
import {
  LatePaymentRecoveryRepository,
  latePaymentAfterRequestedCancellationFailureCode,
} from "@/features/checkout/backend/repositories/late-payment-recovery.repository";
import { WorkspaceCheckoutAccessCodeService } from "@/features/checkout/backend/reservation/access-code.service";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import { startReservationAudit } from "@/features/reservation/backend/reservation-audit";
import {
  type WorkspaceReservationDetails,
  WorkspaceReservationService,
} from "@/features/reservation/backend/workspace-reservation.service";
import { workspaceReservationDetailsFixture } from "@/features/reservation/backend/workspace-reservation.test-utils";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import { standaloneReservationOrderId } from "@/features/reservation/reservation-order-id.test-utils";
import { dotyposCustomerFixture } from "@/shared/testing/dotypos-customer.test-utils";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { waitForPostgresLockWaiter } from "@/shared/testing/workspace-postgres-lock-waiters.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { UnusedAdministrationCustomerDirectory } from "./customer-directory.test-utils";
import {
  ReservationAdministrationService,
  type ReservationCancellationInput,
} from "./reservation-administration.service";
import { ReservationRestorationService } from "./reservation-restoration.service";

const testDatabase = await createWorkspacePostgresSuiteDatabase(
  "reservation_invoice_cancellation"
);
afterAll(() => testDatabase?.close());

const testKit = testDatabase
  ? makeInvoiceCancellationTestKit(testDatabase)
  : null;
const requireKit = () => {
  if (!testKit) {
    throw new Error("No test database: set WORKSPACE_TEST_DATABASE_URL");
  }
  return testKit;
};
const runFioRepository = <A, E>(
  effect: Effect.Effect<A, E, FioPaymentSettlementRepository>
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        FioPaymentSettlementRepository.Default.pipe(
          Layer.provide(requireTestDatabase(testDatabase).layer)
        )
      )
    )
  );
const testKeyId = accountingSnapshotKeyIdSchema.make("K202611");
const missingKey = new AccountingSnapshotKeyError({
  keyId: testKeyId,
  message: "Synthetic key is unavailable.",
});
const readableKey = {
  id: testKeyId,
  secret: "synthetic corrective document secret!",
};

const requestedInvoice = {
  purpose: "personal",
  invoice: "requested",
  address: {
    line1: "Synthetic 1",
    city: "Praha",
    postalCode: "100 00",
    country: "CZ",
  },
} as const;

/**
 * Reservation cancellation over the suite database: the real reservation
 * and invoice repositories, with Dotypos, the reservation email, the
 * provider reservation read and the notice email faked.
 */
const makeCancellation = (
  options: {
    readonly encryptionKeyFails?: boolean;
    readonly decryptionKeyFails?: boolean;
    /** What Dotypos holds of the booking by now. */
    readonly booked?: Partial<WorkspaceReservationDetails>;
    /** What it holds once it is asked to cancel, when that changed since. */
    readonly bookedAtCancel?: Partial<WorkspaceReservationDetails>;
    /** Runs in the claim's transaction, just before the reservation is claimed. */
    readonly beforeClaim?: Effect.Effect<void>;
    /** Runs in the claim's transaction, after the claim, before it commits. */
    readonly afterClaim?: Effect.Effect<void>;
    /** Runs while Dotypos cancels, after the claim committed. */
    readonly duringProviderCancel?: Effect.Effect<void, DotyposUnavailable>;
    /** Dotypos cancels the booking, but its answer never arrives. */
    readonly losesAnswer?: boolean;
  } = {}
) => {
  const repositories = requireKit().layer({
    getActive: options.encryptionKeyFails
      ? Effect.fail(missingKey)
      : Effect.succeed(readableKey),
    getById: () =>
      options.decryptionKeyFails
        ? Effect.fail(missingKey)
        : Effect.succeed(readableKey),
  });
  const deliver = mock(
    (_input: Parameters<InvoiceCancellationNotices["Service"]["deliver"]>[0]) =>
      Effect.succeed({
        changed: true,
        notices: {
          customer: "not_owed" as const,
          internal: "accepted" as const,
          needsAttention: false,
        },
      })
  );
  const cancelReservation = mock(
    () => options.duringProviderCancel ?? Effect.void
  );
  /** The booking as Dotypos holds it when it is asked to cancel. */
  const readLiveBooking = () => {
    const { customer, reservedFrom, reservedUntil } =
      workspaceReservationDetailsFixture({
        ...options.booked,
        ...options.bookedAtCancel,
      });
    return {
      customer: requireValue(customer, "Expected the booking's customer"),
      reservation: Schema.decodeSync(DotyposReservationSchema)({
        id: "synthetic-booking",
        _branchId: "branch",
        _cloudId: "cloud",
        _customerId: customer.id,
        _tableId: "table",
        startDate: reservedFrom.toString(),
        endDate: reservedUntil.toString(),
        seats: "1",
        status:
          options.losesAnswer && cancelReservation.mock.calls.length > 0
            ? "CANCELLED"
            : "CONFIRMED",
      }),
    };
  };
  const reservations = Layer.effect(
    WorkspaceReservationRepository,
    Effect.map(WorkspaceReservationRepository, (real) => ({
      ...real,
      claimRequestedCancellation: (
        input: Parameters<typeof real.claimRequestedCancellation>[0]
      ) =>
        (options.beforeClaim ?? Effect.void).pipe(
          Effect.andThen(real.claimRequestedCancellation(input)),
          Effect.tap(() => options.afterClaim ?? Effect.void)
        ),
    }))
  ).pipe(
    Layer.provide(WorkspaceReservationRepository.Default),
    Layer.provide(repositories)
  );
  const invoiceCancellation = InvoiceCancellationService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        repositories,
        Layer.mock(InvoiceCancellationNotices, { deliver })
      )
    )
  );
  const layer = ReservationAdministrationService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        repositories,
        reservations,
        invoiceCancellation,
        Layer.mock(DotyposService, {
          getCustomer: () =>
            Effect.sync(() => readLiveBooking().customer).pipe(Effect.asSome),
          getReservationWithoutCustomer: () =>
            Effect.sync(() => readLiveBooking().reservation),
          setReservationStatusIf: ({ check }) =>
            Effect.sync(() => readLiveBooking().reservation).pipe(
              Effect.tap(check),
              Effect.tap(cancelReservation),
              Effect.tap(() =>
                options.losesAnswer
                  ? Effect.fail(
                      new DotyposUncertain({
                        operation: "setReservationStatusIf",
                        reason: "timeout",
                      })
                    )
                  : Effect.void
              )
            ),
        }),
        Layer.mock(ReservationRestorationService, {}),
        Layer.mock(ReservationInvoiceService, {}),
        Layer.mock(PaidFulfillmentQueueService, {}),
        Layer.mock(WorkspaceReservationEmailService, {
          sendCancellationEmail: () => Effect.void,
        }),
        Layer.mock(WorkspaceReservationService, {
          getReservation: (id: WorkspaceReservationId) =>
            Effect.promise(async () => {
              const [row] = await requireKit().query<{
                dotypos_reservation_id: string;
              }>(
                "select dotypos_reservation_id from workspace_reservations where id = $1",
                [id]
              );
              if (!row) throw new Error("Expected a booked reservation");
              return workspaceReservationDetailsFixture({
                id,
                dotyposReservationId: DotyposReservationIdSchema.make(
                  row.dotypos_reservation_id
                ),
                providerStatus: "CONFIRMED",
                ...options.booked,
              });
            }),
        })
      )
    )
  );
  const cancel = (
    input: ReservationCancellationInput,
    actionId = crypto.randomUUID(),
    verdicts: AdministrationVerdict[] = []
  ) =>
    Effect.runPromise(
      ReservationAdministrationService.pipe(
        Effect.flatMap((service) => service.cancel(input)),
        Effect.provideService(CurrentAdministrationAction, {
          id: actionId,
          markReplayed: Effect.void,
          nameRecord: () => Effect.void,
          reportVerdict: (verdict) =>
            Effect.sync(() => {
              verdicts.push(verdict);
            }),
        }),
        Effect.provide(layer)
      )
    );
  const cancelFailure = (input: ReservationCancellationInput) =>
    Effect.runPromise(
      ReservationAdministrationService.pipe(
        Effect.flatMap((service) => Effect.flip(service.cancel(input))),
        Effect.provide(layer)
      )
    );
  const readAudit = (
    input: Parameters<
      ReservationAdministrationService["Service"]["readAudit"]
    >[0]
  ) =>
    Effect.runPromise(
      ReservationAdministrationService.pipe(
        Effect.flatMap((service) => service.readAudit(input)),
        Effect.provide(layer)
      )
    );
  /** Cancels through the invoice, whose cancellation takes the booking along. */
  const cancelInvoice = (
    input: Parameters<InvoiceAdministrationService["Service"]["cancel"]>[0]
  ) =>
    Effect.runPromise(
      InvoiceAdministrationService.pipe(
        Effect.flatMap((service) => Effect.result(service.cancel(input))),
        Effect.provide(
          InvoiceAdministrationService.Default.pipe(
            Layer.provide(
              Layer.mergeAll(
                layer,
                invoiceCancellation,
                repositories,
                UnusedAdministrationCustomerDirectory,
                Layer.mock(DotyposService, {}),
                Layer.mock(InvoiceEmailDeliveryService, {}),
                Layer.mock(ManualInvoiceCreationRequests, {})
              )
            )
          )
        )
      )
    );
  return {
    cancel,
    cancelFailure,
    cancelInvoice,
    cancelReservation,
    deliver,
    readAudit,
  };
};

/**
 * Reservation restore over the suite database. The restore itself confirms
 * the reservation with the real repository write, as main's restore does in
 * its finalize transaction; the replacement issues through the real invoice
 * service and repositories, with Dotypos and the invoice email faked.
 */
const makeRestoration = (
  options: {
    readonly billingUpdateFails?: boolean;
    readonly decryptionKeyFails?: boolean;
  } = {}
) => {
  const repositories = requireKit().layer({
    getActive: Effect.succeed(readableKey),
    getById: () =>
      options.decryptionKeyFails
        ? Effect.fail(missingKey)
        : Effect.succeed(readableKey),
  });
  const delivered = mock((_input: { readonly paymentAttemptId: string }) => {});
  const billingUpdates = mock((_customerId: string) => {});
  const enqueue = mock(
    (
      _input: Parameters<PaidFulfillmentQueueService["Service"]["enqueue"]>[0]
    ) => Effect.void
  );
  const reservations = WorkspaceReservationRepository.Default.pipe(
    Layer.provide(repositories)
  );
  const restoration = Layer.effect(
    ReservationRestorationService,
    Effect.gen(function* () {
      const repository = yield* WorkspaceReservationRepository;
      const { transaction } = yield* WorkspaceDatabase;
      return ReservationRestorationService.of({
        restore: ({ actor, reservationId }) =>
          repository.findById(reservationId).pipe(
            Effect.flatMap((current) => {
              const cancelledAt =
                current?.reservationState === "cancelled"
                  ? current.reservationCancelledAt
                  : null;
              return cancelledAt
                ? transaction(
                    startReservationAudit(actor).pipe(
                      Effect.flatMap((audit) =>
                        repository.markAdministrationRestored({
                          audit,
                          id: reservationId,
                          cancelledAt,
                          restoredAt: Temporal.Now.instant(),
                          restorationEmailOwed: false,
                        })
                      )
                    )
                  ).pipe(Effect.as("restored" as const))
                : Effect.succeed("already_confirmed" as const);
            }),
            Effect.map((outcome) => ({
              result: {
                outcome,
                email: "not_requested" as const,
                access: "not_needed" as const,
              },
              verdict:
                outcome === "restored"
                  ? ("changed" as const)
                  : ("unchanged" as const),
            })),
            Effect.orDie
          ),
      });
    })
  ).pipe(Layer.provide(Layer.merge(reservations, repositories)));
  const reservationInvoices = ReservationInvoiceService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        repositories,
        reservations,
        Layer.mock(DotyposService, {
          updateCustomerBillingDetails: (customerId) =>
            options.billingUpdateFails
              ? // A typed failure, as Dotypos fails.
                Effect.fail(
                  new DotyposUnavailable({
                    operation: "updateCustomerBillingDetails",
                    reason: "server",
                  })
                )
              : Effect.sync(() => billingUpdates(customerId)),
        }),
        Layer.mock(InvoiceEmailDeliveryService, {
          deliverByPaymentAttemptId: (input) =>
            Effect.sync(() => delivered(input)).pipe(
              Effect.as({ status: "delivered" as const, changed: true })
            ),
        })
      )
    )
  );
  const services = Layer.mergeAll(
    repositories,
    reservations,
    restoration,
    reservationInvoices,
    Layer.mock(PaidFulfillmentQueueService, { enqueue }),
    Layer.mock(InvoiceCancellationService, {}),
    Layer.mock(DotyposService, {}),
    Layer.mock(WorkspaceReservationEmailService, {}),
    Layer.mock(WorkspaceReservationService, {})
  );
  const layer = Layer.merge(
    ReservationAdministrationService.Default.pipe(Layer.provide(services)),
    reservationInvoices
  );
  const restore = async (reservationId: WorkspaceReservationId) => {
    const actor = await requireKit().makeActor(
      `reservation-restore-${crypto.randomUUID()}`
    );
    return Effect.runPromise(
      ReservationAdministrationService.pipe(
        Effect.flatMap((service) =>
          service.restore({
            actor,
            reservationId,
            acknowledgeRefundedPayment: false,
            sendRestorationEmail: false,
          })
        ),
        Effect.provide(layer)
      )
    );
  };
  /** What the restore preview reads. */
  const plan = (reservationId: WorkspaceReservationId) =>
    Effect.runPromise(
      ReservationInvoiceService.pipe(
        Effect.flatMap((service) =>
          service.planRestoredInvoice({ reservationId })
        ),
        Effect.provide(layer)
      )
    );
  return { billingUpdates, delivered, enqueue, plan, restore };
};

/**
 * Delivery reports over the suite database: the real fulfillment ledger,
 * invoice service and repositories, with Dotypos and the invoice email faked.
 */
const makeDeliveryReports = (
  options: {
    /** Runs while Dotypos takes the buyer, before the invoice is issued. */
    readonly duringBillingUpdate?: Effect.Effect<void>;
  } = {}
) => {
  const repositories = requireKit().layer();
  const reservations = WorkspaceReservationRepository.Default.pipe(
    Layer.provide(repositories)
  );
  const billingUpdates = mock((_customerId: string) => {});
  const delivered = mock((_input: { readonly paymentAttemptId: string }) => {});
  const reservationInvoices = ReservationInvoiceService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        repositories,
        reservations,
        Layer.mock(DotyposService, {
          updateCustomerBillingDetails: (customerId) =>
            Effect.sync(() => billingUpdates(customerId)).pipe(
              Effect.andThen(options.duringBillingUpdate ?? Effect.void)
            ),
        }),
        Layer.mock(InvoiceEmailDeliveryService, {
          deliverByPaymentAttemptId: (input) =>
            Effect.sync(() => delivered(input)).pipe(
              Effect.as({ status: "delivered" as const, changed: true })
            ),
        })
      )
    )
  );
  const layer = ReservationFulfillment.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        repositories,
        reservations,
        reservationInvoices,
        FulfillmentLedger.Default.pipe(Layer.provide(repositories)),
        recordCheckoutAnalytics().layer,
        Layer.mock(DotyposService, {}),
        Layer.mock(WorkspaceReservationService, {}),
        Layer.mock(WorkspaceReservationEmailService, {}),
        Layer.mock(WorkspaceCheckoutAccessCodeService, {}),
        Layer.mock(CustomerEmailLocaleService, {}),
        Layer.mock(ReservationAuthorDirectory, {})
      )
    )
  );
  const report = (input: {
    readonly deliveryId: EmailDeliveryId;
    readonly reservationId: WorkspaceReservationId;
  }) =>
    Effect.runPromise(
      ReservationFulfillment.pipe(
        Effect.flatMap((fulfillment) =>
          fulfillment.recordDelivery({
            deliveryId: input.deliveryId,
            outcome: "delivered",
            occurredAt: Temporal.Now.instant(),
            accessEmail: { reservationId: input.reservationId },
          })
        ),
        Effect.provide(layer)
      )
    );
  return { billingUpdates, delivered, report };
};

/** A finished booking that asked for an invoice, was moved, and awaits the report of its new access details. */
const createResentReservation = async () => {
  const { reservation } = await requireKit().createPaidReservation({
    billing: requestedInvoice,
  });
  const deliveryId = EmailDeliveryIdSchema.make(
    `resend-${crypto.randomUUID()}`
  );
  await requireKit().query(
    "update workspace_reservations set fulfillment_state = 'awaiting_delivery', access_delivery_refresh_at = now(), active_customer_email_delivery_id = $1 where id = $2",
    [deliveryId, reservation.id]
  );
  return { deliveryId, reservationId: reservation.id };
};

const readDelivery = async (reservationId: WorkspaceReservationId) => {
  const [row] = await requireKit().query<{
    reservation_state: string;
    fulfillment_state: string;
    fulfilled_at: Date | null;
  }>(
    "select reservation_state, fulfillment_state, fulfilled_at from workspace_reservations where id = $1",
    [reservationId]
  );
  return row;
};

const readLatestInvoice = (reservationId: WorkspaceReservationId) =>
  requireKit().run(
    Effect.flatMap(InvoiceRepository, (invoices) =>
      invoices.findLatestByReservationId(reservationId)
    )
  );

const readInvoiceChain = (reservationId: string) =>
  requireKit().query<{
    id: string;
    invoice_number: string;
    replaces_invoice_id: string | null;
  }>(
    "select id, invoice_number, replaces_invoice_id from invoices where workspace_reservation_id = $1 order by issued_at, invoice_number",
    [reservationId]
  );

const readCreditNotes = (invoiceId: string) =>
  requireKit().query(
    "select * from corrective_documents where cancelled_invoice_id = $1",
    [invoiceId]
  );

const readState = async (reservationId: string, invoiceId?: string) => {
  const [reservation] = await requireKit().query<{ reservation_state: string }>(
    "select reservation_state from workspace_reservations where id = $1",
    [reservationId]
  );
  const cancellations = invoiceId
    ? await requireKit().query<{ cause: string; source: string }>(
        "select cause, source from invoice_cancellations where invoice_id = $1",
        [invoiceId]
      )
    : [];
  return {
    reservation: reservation?.reservation_state,
    cancellations,
  };
};

/** What staff see of the booking's money before they confirm a change. */
const readPaymentFacts = (id: WorkspaceReservationId) =>
  requireKit().run(
    Effect.gen(function* () {
      const { db } = yield* WorkspaceDatabase;
      const [reservation] = yield* db
        .select()
        .from(workspaceReservations)
        .where(eq(workspaceReservations.id, id));
      return yield* readReservationPaymentFacts(db, {
        bookedDay: null,
        dotyposCancellation: null,
        reservation: requireValue(reservation, "Expected the booking"),
      });
    })
  );

/** The version the booking's page issues for what staff see on it. */
const readFactsVersion = async (id: WorkspaceReservationId) => {
  const { customer, reservedFrom, reservedUntil } =
    workspaceReservationDetailsFixture({ id });
  const [reservation] = await requireKit().run(
    Effect.flatMap(WorkspaceDatabase, ({ db }) =>
      db
        .select({
          reservationDetails: workspaceReservations.reservationDetails,
        })
        .from(workspaceReservations)
        .where(eq(workspaceReservations.id, id))
    )
  );
  return getReservationFactsVersion({
    customer,
    interval: { startsAt: reservedFrom, endsAt: reservedUntil },
    now: new Date(),
    paymentFacts: await readPaymentFacts(id),
    reservationDetails: requireValue(reservation, "Expected the booking")
      .reservationDetails,
  });
};

const cancellationInput = async (
  reservationId: WorkspaceReservationId,
  confirmedConsequences?: ReservationCancellationInput["confirmedConsequences"]
): Promise<ReservationCancellationInput> => ({
  actor: await requireKit().makeActor(`reservation-cancel-${reservationId}`),
  ...(confirmedConsequences && { confirmedConsequences }),
  reservationId,
  sendCancellationEmail: false,
});

describe.skipIf(!testDatabase)(
  "Reservation cancellation with its invoice on disposable Postgres",
  () => {
    test("cancels the reservation and its live invoice together, then sends the notices", async () => {
      const { invoice, reservation } =
        await requireKit().issueReservationInvoice();
      const { cancel, deliver } = makeCancellation();

      const result = await cancel(
        await cancellationInput(reservation.id, {
          invoice: true,
          customerNotice: false,
        })
      );

      expect(result).toMatchObject({
        outcome: "cancelled",
        invoice: {
          outcome: "cancelled",
          invoiceId: invoice.id,
          invoiceNumber: invoice.invoiceNumber,
          correctiveDocumentNumber: expect.stringMatching(/^WS-OD-/),
        },
      });
      expect(await readState(reservation.id, invoice.id)).toEqual({
        reservation: "cancelled",
        cancellations: [
          { cause: "reservation_cancellation", source: "dhw-cli" },
        ],
      });
      // The reservation keeps its own record of why it was cancelled beside
      // the invoice's cancellation cause.
      const [reservationCause] = await requireKit().query<{
        cancellation_cause: string | null;
      }>(
        "select cancellation_cause from workspace_reservations where id = $1",
        [reservation.id]
      );
      expect(reservationCause?.cancellation_cause).toBe("operator");
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(deliver.mock.calls[0]?.[0].invoiceId).toBe(invoice.id);
    });

    describe("the money staff confirm", () => {
      const czk = (value: number) => ({ value, exponent: 2, currency: "CZK" });
      const paidBooking = async (columns: string) => {
        const paid = await requireKit().createPaidReservation();
        const [attempt] = await requireKit().query<{ amount: number }>(
          `update payment_attempts set ${columns} where id = $1 returning amount_value::int as amount`,
          [paid.paymentAttemptId]
        );
        return {
          amount: requireValue(attempt, "Expected the payment").amount,
          ...paid,
        };
      };
      const readRefund = async (paymentAttemptId: string) => {
        const [attempt] = await requireKit().query<{ refund_state: string }>(
          "select refund_state from payment_attempts where id = $1",
          [paymentAttemptId]
        );
        return attempt?.refund_state;
      };

      test("is what the cancellation leaves owed", async () => {
        const { amount, paymentAttemptId, reservation } = await paidBooking(
          "refund_state = 'not_required'"
        );
        const confirmedFactsVersion = await readFactsVersion(reservation.id);
        expect(await readPaymentFacts(reservation.id)).toEqual({
          funding: "paid",
          amounts: [
            {
              paid: czk(amount),
              returned: czk(0),
              toReturn: czk(amount),
              dropped: czk(0),
            },
          ],
          passEntry: null,
        });

        await makeCancellation().cancel({
          ...(await cancellationInput(reservation.id)),
          confirmedFactsVersion,
        });

        expect(await readRefund(paymentAttemptId)).toBe("required");
        // Restoring pays for the booking again, so nothing stays owed.
        expect((await readPaymentFacts(reservation.id)).amounts).toEqual([
          {
            paid: czk(amount),
            returned: czk(0),
            toReturn: czk(0),
            dropped: czk(amount),
          },
        ]);
      });

      test("owes nothing more after a refund that was settled", async () => {
        const { amount, paymentAttemptId, reservation } = await paidBooking(
          "refund_state = 'refunded', refunded_amount_value = 1000, refunded_at = now()"
        );
        const confirmedFactsVersion = await readFactsVersion(reservation.id);
        expect((await readPaymentFacts(reservation.id)).amounts).toEqual([
          {
            paid: czk(amount),
            returned: czk(1000),
            toReturn: czk(0),
            dropped: czk(0),
          },
        ]);

        await makeCancellation().cancel({
          ...(await cancellationInput(reservation.id)),
          confirmedFactsVersion,
        });

        expect(await readRefund(paymentAttemptId)).toBe("refunded");
      });

      test("owes the rest of a refund that was only partly returned", async () => {
        const { amount, paymentAttemptId, reservation } = await paidBooking(
          "refund_state = 'required', refund_target_value = amount_value, refunded_amount_value = 1000, refunded_at = now()"
        );
        const confirmedFactsVersion = await readFactsVersion(reservation.id);
        expect((await readPaymentFacts(reservation.id)).amounts).toEqual([
          {
            paid: czk(amount),
            returned: czk(1000),
            toReturn: czk(amount - 1000),
            dropped: czk(0),
          },
        ]);

        await makeCancellation().cancel({
          ...(await cancellationInput(reservation.id)),
          confirmedFactsVersion,
        });

        expect(await readRefund(paymentAttemptId)).toBe("required");
        expect((await readPaymentFacts(reservation.id)).amounts).toEqual([
          {
            paid: czk(amount),
            returned: czk(1000),
            toReturn: czk(0),
            dropped: czk(amount - 1000),
          },
        ]);
      });

      test("says a booking that cost nothing is free", async () => {
        const { reservation } = await paidBooking(
          "provider = 'internal', provider_order_id = null, amount_value = 0"
        );

        expect(await readPaymentFacts(reservation.id)).toEqual({
          funding: "free",
          amounts: [],
          passEntry: null,
        });
      });

      test("refuses the cancellation and changes nothing once a refund came between", async () => {
        const { paymentAttemptId, reservation } = await paidBooking(
          "refund_state = 'not_required'"
        );
        const confirmedFactsVersion = await readFactsVersion(reservation.id);
        await requireKit().query(
          "update payment_attempts set refund_state = 'refunded', refunded_amount_value = 1000, refunded_at = now() where id = $1",
          [paymentAttemptId]
        );
        const { cancelFailure, cancelReservation } = makeCancellation();

        expect(
          await cancelFailure({
            ...(await cancellationInput(reservation.id)),
            confirmedFactsVersion,
          })
        ).toMatchObject({
          code: "not_cancellable",
          reason: "confirmation_stale",
        });
        expect(cancelReservation).not.toHaveBeenCalled();
        expect((await readState(reservation.id)).reservation).toBe("confirmed");
      });

      test.each([
        [
          "time",
          {
            reservedFrom: Temporal.Instant.from("2099-06-02T08:00:00Z"),
            reservedUntil: Temporal.Instant.from("2099-06-02T16:00:00Z"),
          },
        ],
        [
          "customer",
          { customer: dotyposCustomerFixture("other-synthetic-customer") },
        ],
      ])(
        "refuses a booking whose %s changed after staff saw it, until they confirm again",
        async (_what, booked) => {
          const { reservation } = await paidBooking(
            "refund_state = 'not_required'"
          );
          const confirmedFactsVersion = await readFactsVersion(reservation.id);
          const input = await cancellationInput(reservation.id);
          const { cancel, cancelFailure, cancelReservation } = makeCancellation(
            { booked }
          );

          expect(
            await cancelFailure({ ...input, confirmedFactsVersion })
          ).toMatchObject({ reason: "confirmation_stale" });
          expect(cancelReservation).not.toHaveBeenCalled();
          expect((await readState(reservation.id)).reservation).toBe(
            "confirmed"
          );
          // Released `dhw` binaries confirm no facts.
          expect(await cancel(input)).toMatchObject({ outcome: "cancelled" });
        }
      );

      test("corrects the invoice once when Dotypos cancelled the booking and its answer was lost", async () => {
        const { invoice, reservation } =
          await requireKit().issueReservationInvoice();
        const input = {
          invoiceId: String(invoice.id),
          actor: await requireKit().makeActor("invoice-lost-answer"),
          confirmedCustomerNotice: false,
          reservation: {
            confirmedFactsVersion: await readFactsVersion(reservation.id),
            sendCancellationEmail: false,
          },
        };
        const { cancelInvoice, cancelReservation, deliver } = makeCancellation({
          losesAnswer: true,
        });

        expect(Result.isSuccess(await cancelInvoice(input))).toBe(true);

        expect(cancelReservation).toHaveBeenCalledTimes(1);
        expect(deliver).toHaveBeenCalledTimes(1);
        const state = await readState(reservation.id, invoice.id);
        expect(state.reservation).toBe("cancelled");
        expect(state.cancellations).toHaveLength(1);
      });

      test("cancels nothing through the invoice once a refund or the time changed", async () => {
        const { invoice, paymentAttemptId, reservation } =
          await requireKit().issueReservationInvoice();
        const confirmedFactsVersion = await readFactsVersion(reservation.id);
        const input = {
          invoiceId: String(invoice.id),
          actor: await requireKit().makeActor("invoice-with-booking"),
          confirmedCustomerNotice: false,
          reservation: { confirmedFactsVersion, sendCancellationEmail: false },
        };
        const refused = {
          failure: {
            _tag: "ReservationAdministrationError",
            reason: "confirmation_stale",
          },
        };
        const untouched = { reservation: "confirmed", cancellations: [] };

        const moved = makeCancellation({
          booked: {
            reservedFrom: Temporal.Instant.from("2099-06-02T08:00:00Z"),
          },
        });
        expect(await moved.cancelInvoice(input)).toMatchObject(refused);
        expect(await readState(reservation.id, invoice.id)).toEqual(untouched);

        const movedMeanwhile = makeCancellation({
          bookedAtCancel: {
            reservedFrom: Temporal.Instant.from("2099-06-02T08:00:00Z"),
          },
        });
        expect(await movedMeanwhile.cancelInvoice(input)).toMatchObject(
          refused
        );
        expect(movedMeanwhile.cancelReservation).not.toHaveBeenCalled();
        expect(movedMeanwhile.deliver).not.toHaveBeenCalled();
        // The claim was made, so it ends as a failed one staff confirm again.
        const onlyClaimed = {
          ...untouched,
          reservation: "cancellation_failed",
        };
        expect(await readState(reservation.id, invoice.id)).toEqual(
          onlyClaimed
        );

        const { cancelInvoice, cancelReservation } = makeCancellation();
        await requireKit().query(
          "update payment_attempts set refund_state = 'refunded', refunded_amount_value = 1000, refunded_at = now() where id = $1",
          [paymentAttemptId]
        );
        expect(await cancelInvoice(input)).toMatchObject(refused);
        expect(cancelReservation).not.toHaveBeenCalled();
        expect(await readState(reservation.id, invoice.id)).toEqual(
          onlyClaimed
        );

        expect(
          await cancelInvoice({
            ...input,
            reservation: {
              ...input.reservation,
              confirmedFactsVersion: await readFactsVersion(reservation.id),
            },
          })
        ).toMatchObject({ success: { outcome: "cancelled" } });
      });

      test("counts every transfer once, each currency on its own, before and after the cancellation and the restore", async () => {
        const { amount, paymentAttemptId, reservation } = await paidBooking(
          "provider = 'fio', provider_order_id = '9000000007', last_provider_operation_id = 'extra-winner'"
        );
        await requireKit().query(
          `insert into fio_payment_settlements
            (order_id, payment_attempt_id, account_key, movement_id, variable_symbol, amount_value, decimal_amount, currency, booking_date, observed_at, disposition, refunded_at)
            select order_id, id, 'synthetic-account', movement, '9000000007', value, decimal, unit, current_date, now(), disposition, case when disposition = 'refunded' then now() end
            from payment_attempts cross join (values
              ('extra-winner', $2::int, null, 'CZK', 'winner'),
              ('extra-duplicate', $2::int, null, 'CZK', 'refund_required'),
              ('extra-returned', 5000, null, 'CZK', 'refunded'),
              ('extra-euro', null, '20.5', 'EUR', 'refund_required')
            ) as evidence(movement, value, decimal, unit, disposition)
            where id = $1`,
          [paymentAttemptId, amount]
        );
        const eur = (value: number) => ({
          value,
          exponent: 2,
          currency: "EUR",
        });
        const amounts = async () =>
          (await readPaymentFacts(reservation.id)).amounts;
        const euro = {
          paid: eur(2050),
          returned: eur(0),
          toReturn: eur(2050),
          dropped: eur(0),
        };
        expect(await amounts()).toEqual([
          {
            paid: czk(2 * amount + 5000),
            returned: czk(5000),
            toReturn: czk(2 * amount),
            dropped: czk(0),
          },
          euro,
        ]);

        await makeCancellation().cancel({
          ...(await cancellationInput(reservation.id)),
          confirmedFactsVersion: await readFactsVersion(reservation.id),
        });
        const owed = await requireKit().query<{ owed: string }>(
          "select sum(amount_value)::int as owed from fio_payment_settlements where payment_attempt_id = $1 and disposition = 'refund_required' and currency = 'CZK'",
          [paymentAttemptId]
        );
        expect(Number(owed[0]?.owed)).toBe(2 * amount);
        const beforeRestoring = {
          paid: czk(2 * amount + 5000),
          returned: czk(5000),
          toReturn: czk(amount),
          dropped: czk(amount),
        };
        expect(await amounts()).toEqual([beforeRestoring, euro]);

        await makeRestoration().restore(reservation.id);
        // The duplicate stays owed; cancelling again would owe the winner too.
        const [left] = await requireKit().query<{ owed: string }>(
          "select sum(amount_value)::int as owed from fio_payment_settlements where payment_attempt_id = $1 and disposition = 'refund_required' and currency = 'CZK'",
          [paymentAttemptId]
        );
        expect(Number(left?.owed)).toBe(amount);
      });
    });

    test("tracks and preserves a manually refunded Fio winner independently of its duplicate", async () => {
      const { reservation, paymentAttemptId } =
        await requireKit().issueReservationInvoice();
      await requireKit().query(
        "update payment_attempts set provider = 'fio', provider_order_id = '9000000000', last_provider_operation_id = 'manual-fio-winner' where id = $1",
        [paymentAttemptId]
      );
      await requireKit().query(
        `insert into fio_payment_settlements
          (order_id, payment_attempt_id, account_key, movement_id, variable_symbol, amount_value, currency, booking_date, observed_at, disposition)
          select order_id, id, 'synthetic-account', evidence.movement_id, '9000000000', amount_value, currency, current_date, now(), evidence.disposition
          from payment_attempts cross join (values ('manual-fio-winner', 'winner'), ('manual-fio-duplicate', 'refund_required')) as evidence(movement_id, disposition)
          where id = $1`,
        [paymentAttemptId]
      );
      const listEvidence = () =>
        runFioRepository(
          Effect.flatMap(FioPaymentSettlementRepository, (repo) =>
            repo.listForOrder(reservation.id)
          )
        );
      const before = await listEvidence();
      const winner = before.find(
        ({ movementId }) => movementId === "manual-fio-winner"
      );
      const duplicate = before.find(
        ({ movementId }) => movementId === "manual-fio-duplicate"
      );
      assert(winner, "Expected manual-fio-winner settlement");
      assert(duplicate, "Expected manual-fio-duplicate settlement");

      const { cancel } = makeCancellation();
      expect(
        await cancel(await cancellationInput(reservation.id))
      ).toMatchObject({
        outcome: "cancelled",
      });
      const cancelled = await listEvidence();
      expect(cancelled.find(({ id }) => id === winner.id)?.disposition).toBe(
        "refund_required"
      );
      expect(cancelled.find(({ id }) => id === duplicate.id)).toEqual(
        duplicate
      );

      const refundedAt = Temporal.Now.instant().round({
        smallestUnit: "millisecond",
      });
      const recordRefund = (id: string, at: Temporal.Instant) =>
        runFioRepository(
          Effect.flatMap(FioPaymentSettlementRepository, (repo) =>
            repo.markManualRefunded(id, at)
          )
        );
      expect(await recordRefund(winner.id, refundedAt)).toMatchObject({
        disposition: "refunded",
      });
      expect(
        (
          await recordRefund(winner.id, refundedAt.add({ seconds: 1 }))
        )?.refundedAt?.equals(refundedAt)
      ).toBe(true);

      const { restore } = makeRestoration();
      expect(await restore(reservation.id)).toMatchObject({
        outcome: "restored",
      });
      const restored = await listEvidence();
      expect(restored.find(({ id }) => id === winner.id)?.disposition).toBe(
        "refunded"
      );
      expect(restored.find(({ id }) => id === duplicate.id)).toEqual(duplicate);
      expect(
        await requireKit().query(
          "select refund_state from payment_attempts where id = $1",
          [paymentAttemptId]
        )
      ).toEqual([{ refund_state: "refunded" }]);
    });

    describe("a QR payment whose late recovery needs review", () => {
      const refundedAt = Temporal.Instant.from("2026-11-20T10:00:00Z");

      /** A held booking whose late QR payment Workspace couldn't settle. */
      const bookingUnderReview = async (name: string) => {
        const { reservation, paymentAttemptId } =
          await requireKit().issueReservationInvoice();
        const movementId = `review-${name}`;
        const { query } = requireKit();
        await query(
          "update workspace_reservations set reservation_state = 'held', fulfillment_state = 'not_started', fulfilled_at = null, failure_code = 'late_payment_original_confirmed' where id = $1",
          [reservation.id]
        );
        await query(
          "update payment_attempts set provider = 'fio', provider_order_id = $2, last_provider_operation_id = $2 where id = $1",
          [paymentAttemptId, movementId]
        );
        await query(
          `insert into late_payment_recoveries
            (payment_attempt_id, workspace_reservation_id, original_dotypos_reservation_id, state, verified_paid_at, completed_at, failure_code, provider_operation_id)
            values ($1, $2, 'original-' || $2, 'review_required', now(), now(), 'late_payment_original_confirmed', $3)`,
          [paymentAttemptId, reservation.id, movementId]
        );
        await query(
          `insert into fio_payment_settlements
            (order_id, payment_attempt_id, account_key, movement_id, variable_symbol, amount_value, currency, booking_date, observed_at, disposition)
            select order_id, id, 'synthetic-account', $2, '9000000001', amount_value, currency, current_date, now(), 'review_required'
            from payment_attempts where id = $1`,
          [paymentAttemptId, movementId]
        );
        const transfer = async () => {
          const [row] = await runFioRepository(
            Effect.flatMap(FioPaymentSettlementRepository, (repo) =>
              repo.listForOrder(standaloneReservationOrderId(reservation.id))
            )
          );
          return requireValue(row, "QR transfer");
        };
        const { id } = await transfer();
        const payment = async () => {
          const [row] = await query<{
            refund_state: string;
            refunded: number | null;
            paid: number;
          }>(
            "select refund_state, refunded_amount_value::int as refunded, amount_value::int as paid from payment_attempts where id = $1",
            [paymentAttemptId]
          );
          return requireValue(row, "payment attempt");
        };
        const recordRefund = (at = refundedAt) =>
          runFioRepository(
            Effect.flatMap(FioPaymentSettlementRepository, (repo) =>
              repo.markManualRefunded(id, at)
            )
          );
        const owed = async () =>
          (
            await runFioRepository(
              Effect.flatMap(FioPaymentSettlementRepository, (repo) =>
                repo.listForStaff({ kind: "refund_required" })
              )
            )
          ).some((row) => row.id === id);
        return {
          owed,
          payment,
          paymentAttemptId,
          recordRefund,
          reservation,
          transfer,
        };
      };
      type Reviewed = Awaited<ReturnType<typeof bookingUnderReview>>;

      const expectRefundedOnce = async (reviewed: Reviewed) => {
        expect(await reviewed.transfer()).toMatchObject({
          disposition: "refunded",
          canRecordRefund: false,
        });
        const { paid, refund_state, refunded } = await reviewed.payment();
        expect({ refund_state, refunded }).toEqual({
          refund_state: "refunded",
          refunded: paid,
        });
        expect(await reviewed.owed()).toBe(false);
        // Recording it again answers with the first refund.
        const again = await reviewed.recordRefund(refundedAt.add({ hours: 5 }));
        expect(again?.refundedAt?.equals(refundedAt)).toBe(true);
      };

      test("owes a refund once staff cancel the booking, which they can then record", async () => {
        const reviewed = await bookingUnderReview("cancelled");
        const { cancel } = makeCancellation();
        await cancel(await cancellationInput(reviewed.reservation.id));

        expect(await reviewed.transfer()).toMatchObject({
          disposition: "refund_required",
          canRecordRefund: true,
          recoveryNeededReview: true,
        });
        expect(await reviewed.owed()).toBe(true);
        await reviewed.recordRefund();
        await expectRefundedOnce(reviewed);
      });

      test("can't be recorded as returned while the booking stands", async () => {
        const reviewed = await bookingUnderReview("standing");
        expect(await reviewed.recordRefund()).toBeNull();
        expect(await reviewed.transfer()).toMatchObject({
          disposition: "review_required",
          canRecordRefund: false,
        });
        expect((await reviewed.payment()).refund_state).toBe("not_required");
        expect(await reviewed.owed()).toBe(false);
      });

      // A recovery that cancelled the booking itself never marks the payment.
      test.each(["not_required", "required"])(
        "is owed on a booking already cancelled, its payment %s",
        async (refundState) => {
          const reviewed = await bookingUnderReview(`ended-${refundState}`);
          await requireKit().query(
            "update workspace_reservations set reservation_state = 'cancelled', reservation_cancelled_at = now() where id = $1",
            [reviewed.reservation.id]
          );
          await requireKit().query(
            "update payment_attempts set refund_state = $2 where workspace_reservation_id = $1",
            [reviewed.reservation.id, refundState]
          );
          expect(await reviewed.owed()).toBe(true);
          await reviewed.recordRefund();
          await expectRefundedOnce(reviewed);
        }
      );

      test("is returned once when a cancellation and the recording meet", async () => {
        for (let round = 0; round < 5; round++) {
          const reviewed = await bookingUnderReview(`race-${round}`);
          const { cancel } = makeCancellation();
          const input = await cancellationInput(reviewed.reservation.id);
          const [, recorded] = await Promise.all([
            cancel(input),
            reviewed.recordRefund(),
          ]);
          // Recording waits for the cancellation, or came before it.
          if (recorded === null) await reviewed.recordRefund();
          await expectRefundedOnce(reviewed);
        }
      });

      test("goes back to an accepted payment when the cancelled booking is restored", async () => {
        const reviewed = await bookingUnderReview("restored");
        const { cancel } = makeCancellation();
        await cancel(await cancellationInput(reviewed.reservation.id));
        const { restore } = makeRestoration();
        expect(await restore(reviewed.reservation.id)).toMatchObject({
          outcome: "restored",
        });
        expect(await reviewed.transfer()).toMatchObject({
          disposition: "winner",
          canRecordRefund: false,
        });
        // Nothing went back, so nothing can be recorded as returned.
        expect(await reviewed.recordRefund()).toBeNull();
        expect((await reviewed.payment()).refund_state).toBe("not_required");
      });

      /**
       * Records a refund while `change` is written but not committed. It
       * commits once `untilCommit`, which gets the recording, is over.
       */
      const recordDuring = <E>(
        reviewed: Reviewed,
        change: Effect.Effect<
          unknown,
          E,
          | LatePaymentRecoveryRepository
          | WorkspaceDatabase
          | WorkspaceReservationRepository
        >,
        untilCommit: (recording: Promise<unknown>) => Promise<unknown>
      ) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const { transaction } = yield* WorkspaceDatabase;
            let recording: ReturnType<Reviewed["recordRefund"]> | undefined;
            yield* transaction(
              change.pipe(
                Effect.andThen(
                  Effect.promise(() => {
                    recording = reviewed.recordRefund();
                    return untilCommit(recording);
                  })
                )
              )
            );
            return yield* Effect.promise(() =>
              requireValue(recording, "recording")
            );
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                LatePaymentRecoveryRepository.Default,
                WorkspaceReservationRepository.Default
              ).pipe(
                Layer.provideMerge(requireTestDatabase(testDatabase).layer)
              )
            )
          )
        );

      test("is refused when the recording waited for the booking's restoration", async () => {
        const reviewed = await bookingUnderReview("restoring");
        const { cancel } = makeCancellation();
        await cancel(await cancellationInput(reviewed.reservation.id));
        const actor = await requireKit().makeActor("qr-restoring");
        const restoration = Effect.gen(function* () {
          const repository = yield* WorkspaceReservationRepository;
          const current = yield* repository.findById(reviewed.reservation.id);
          return yield* repository.markAdministrationRestored({
            audit: yield* startReservationAudit(actor),
            id: reviewed.reservation.id,
            cancelledAt: requireValue(
              current?.reservationCancelledAt,
              "cancellation time"
            ),
            restoredAt: Temporal.Now.instant(),
            restorationEmailOwed: false,
          });
        });

        const recorded = await recordDuring(reviewed, restoration, () =>
          waitForPostgresLockWaiter(requireTestDatabase(testDatabase).pool, {
            condition: "locktype in ('transactionid', 'tuple')",
            description: "the recording waiting for the restoration",
          })
        );
        expect(recorded).toBeNull();
        expect(await reviewed.transfer()).toMatchObject({
          disposition: "winner",
          refundedAt: null,
        });
        expect((await reviewed.payment()).refund_state).toBe("not_required");
      });

      test("is refused while its recovery is still being settled, then recorded once", async () => {
        const reviewed = await bookingUnderReview("recovering");
        const { query } = requireKit();
        const { paymentAttemptId } = reviewed;
        await query(
          "update workspace_reservations set reservation_state = 'cancelled', reservation_cancelled_at = now(), payment_state = 'expired', paid_at = null where id = $1",
          [reviewed.reservation.id]
        );
        await query(
          "update payment_attempts set state = 'expired', failure_code = 'payment_expired' where id = $1",
          [paymentAttemptId]
        );
        await query(
          "update fio_payment_settlements set disposition = 'recovery_pending' where payment_attempt_id = $1",
          [paymentAttemptId]
        );
        await query(
          "update late_payment_recoveries set state = 'processing', claimed_at = now(), completed_at = null, failure_code = null where payment_attempt_id = $1",
          [paymentAttemptId]
        );
        const settlement = Effect.flatMap(
          LatePaymentRecoveryRepository,
          (recoveries) =>
            recoveries.requireRefund({
              paymentAttemptId: paymentAttemptIdSchema.make(paymentAttemptId),
              workspaceReservationId: reviewed.reservation.id,
              failureCode: "late_payment_reservation_unavailable",
              completedAt: refundedAt,
            })
        );

        const during = await recordDuring(
          reviewed,
          settlement,
          (recording) => recording
        );
        expect(during).toBeNull();
        expect(await reviewed.transfer()).toMatchObject({
          disposition: "refund_required",
          canRecordRefund: true,
        });
        expect((await reviewed.payment()).refund_state).toBe("required");
        await reviewed.recordRefund();
        await expectRefundedOnce(reviewed);
      });
    });

    test("a failed invoice cancellation rolls the reservation's completion back with it", async () => {
      const { invoice, reservation } =
        await requireKit().issueReservationInvoice();
      const { cancelFailure, cancelReservation, deliver } = makeCancellation({
        encryptionKeyFails: true,
      });

      const failure = await cancelFailure(
        await cancellationInput(reservation.id)
      );

      expect(failure.reason).toBe("record_failed");
      expect(cancelReservation).toHaveBeenCalledTimes(1);
      // Neither is cancelled; the claim is released for a retry.
      expect(await readState(reservation.id, invoice.id)).toEqual({
        reservation: "cancellation_failed",
        cancellations: [],
      });
      expect(deliver).not.toHaveBeenCalled();
    });

    test("records a failed cancellation and its retry once per guarded commit", async () => {
      const { reservation } = await requireKit().issueReservationInvoice();
      const input = await cancellationInput(reservation.id);
      const first = makeCancellation({ encryptionKeyFails: true });
      expect((await first.cancelFailure(input)).reason).toBe("record_failed");

      const replay = makeCancellation();
      const actionId = crypto.randomUUID();
      expect((await replay.cancel(input, actionId)).outcome).toBe("cancelled");
      expect((await replay.cancel(input)).outcome).toBe("already_cancelled");
      expect(replay.cancelReservation).toHaveBeenCalledTimes(1);

      const page = await replay.readAudit({
        actor: input.actor,
        reservationId: reservation.id,
      });
      expect(
        page?.events.map(({ beforeState, afterState, reason }) => [
          beforeState,
          afterState,
          reason,
        ])
      ).toEqual([
        ["cancelling", "cancelled", "cancellation_completed"],
        ["cancellation_failed", "cancelling", "cancellation_reclaimed"],
        ["cancelling", "cancellation_failed", "local_cancellation_failed"],
        ["confirmed", "cancelling", "operator_cancellation"],
      ]);
      assert(page, "Expected audit page");
      const [completed, reclaimed, failed, claimed] = page.events;
      assert(completed, "Expected completed audit event");
      assert(reclaimed, "Expected reclaimed audit event");
      assert(failed, "Expected failed audit event");
      assert(claimed, "Expected claimed audit event");
      expect(completed).toMatchObject({
        causedByEventId: reclaimed.id,
        correlationId: reclaimed.correlationId,
        administrationActionId: actionId,
        actorAccountId: input.actor.administrator.accountId,
        source: "dhw-cli",
        schemaVersion: 1,
      });
      expect(failed).toMatchObject({
        causedByEventId: claimed.id,
        correlationId: claimed.correlationId,
      });
      expect(reclaimed.correlationId).not.toBe(claimed.correlationId);
      expect(JSON.stringify(page)).not.toContain(
        input.actor.administrator.email
      );
      const older = await replay.readAudit({
        actor: input.actor,
        reservationId: reservation.id,
        before: reclaimed.id,
      });
      expect(older?.events.map(({ id }) => id)).toEqual([
        failed.id,
        claimed.id,
      ]);
      expect(
        await requireKit().query(
          "select actor_account_id, source, before_event_id, returned_count from reservation_audit_accesses where reservation_id = $1 order by occurred_at",
          [reservation.id]
        )
      ).toEqual([
        {
          actor_account_id: input.actor.administrator.accountId,
          source: "dhw-cli",
          before_event_id: null,
          returned_count: 4,
        },
        {
          actor_account_id: input.actor.administrator.accountId,
          source: "dhw-cli",
          before_event_id: reclaimed.id,
          returned_count: 2,
        },
      ]);
    });

    test("records a cancellation whose own write failed after Dotypos cancelled, then its retry", async () => {
      const { reservation, invoice } =
        await requireKit().issueReservationInvoice();
      const input = await cancellationInput(reservation.id);
      const failing = makeCancellation();
      const readTransitions = async () => {
        const page = await failing.readAudit({
          actor: input.actor,
          reservationId: reservation.id,
        });
        return page?.events.map(({ beforeState, afterState, reason }) => [
          beforeState,
          afterState,
          reason,
        ]);
      };
      const claimedThenFailed = [
        ["cancelling", "cancellation_failed", "local_cancellation_failed"],
        ["confirmed", "cancelling", "operator_cancellation"],
      ];
      await requireKit().query(
        "alter table workspace_reservations add constraint reject_test_cancelled check (reservation_state <> 'cancelled') not valid"
      );
      try {
        expect((await failing.cancelFailure(input)).reason).toBe(
          "record_failed"
        );
      } finally {
        await requireKit().query(
          "alter table workspace_reservations drop constraint reject_test_cancelled"
        );
      }
      expect(failing.cancelReservation).toHaveBeenCalledTimes(1);
      expect(await readState(reservation.id, invoice.id)).toEqual({
        reservation: "cancellation_failed",
        cancellations: [],
      });
      expect(await readTransitions()).toEqual(claimedThenFailed);

      expect((await makeCancellation().cancel(input)).outcome).toBe(
        "cancelled"
      );
      expect(await readTransitions()).toEqual([
        ["cancelling", "cancelled", "cancellation_completed"],
        ["cancellation_failed", "cancelling", "cancellation_reclaimed"],
        ...claimedThenFailed,
      ]);
    });

    test("records a cancellation Dotypos refused as failed, keeping the invoice, until its retry", async () => {
      const { reservation, invoice } =
        await requireKit().issueReservationInvoice();
      const input = await cancellationInput(reservation.id);
      const refused = makeCancellation({
        duringProviderCancel: Effect.fail(
          new DotyposUnavailable({
            operation: "cancelReservation",
            reason: "server",
          })
        ),
      });

      expect((await refused.cancelFailure(input)).reason).toBe(
        "dotypos_failed"
      );
      expect(await readState(reservation.id, invoice.id)).toEqual({
        reservation: "cancellation_failed",
        cancellations: [],
      });

      const retry = makeCancellation();
      expect((await retry.cancel(input)).outcome).toBe("cancelled");
      const page = await retry.readAudit({
        actor: input.actor,
        reservationId: reservation.id,
      });
      expect(page?.events.map(({ reason }) => reason)).toEqual([
        "cancellation_completed",
        "cancellation_reclaimed",
        "provider_cancellation_failed",
        "operator_cancellation",
      ]);
    });

    test("finishes a forced cancellation Dotypos refused, whatever code it stored", async () => {
      const { db } = requireTestDatabase(testDatabase);
      const paymentAttemptId = paymentAttemptIdSchema.make(
        `forced-${crypto.randomUUID()}`
      );
      const reservation = await Effect.runPromise(
        workspaceFixtures(db).reservation({
          stage: { reservation: "held", payment: "pending" },
          overrides: {
            activePaymentAttemptId: paymentAttemptId,
            reservationHoldExpiresAt: Temporal.Now.instant().add({
              minutes: 30,
            }),
          },
        })
      );
      await Effect.runPromise(
        db.insert(paymentAttempts).values({
          id: paymentAttemptId,
          orderId: standaloneReservationOrderId(reservation.id),
          workspaceReservationId: reservation.id,
          provider: "nexi",
          providerOrderId: NexiOrderIdSchema.make(`order-${paymentAttemptId}`),
          state: "pending",
          amountValue: 29_000,
          amountExponent: 2,
          currency: "CZK",
        })
      );
      const readBooking = async () => {
        const [row] = await Effect.runPromise(
          db
            .select({
              reservationState: workspaceReservations.reservationState,
              cancellationCause: workspaceReservations.cancellationCause,
              paymentState: workspaceReservations.paymentState,
              failureCode: workspaceReservations.failureCode,
              attemptState: paymentAttempts.state,
            })
            .from(workspaceReservations)
            .innerJoin(
              paymentAttempts,
              eq(
                paymentAttempts.workspaceReservationId,
                workspaceReservations.id
              )
            )
            .where(eq(workspaceReservations.id, reservation.id))
        );
        return row;
      };
      const input = await cancellationInput(reservation.id);
      const refused = makeCancellation({
        duringProviderCancel: Effect.fail(
          new DotyposUnavailable({
            operation: "cancelReservation",
            reason: "server",
          })
        ),
      });
      const forced = {
        cancellationCause: "operator",
        paymentState: "cancelled",
        failureCode: "admin_forced_payment_cancellation",
        attemptState: "cancelled",
      };

      expect(
        (await refused.cancelFailure({ ...input, force: true })).reason
      ).toBe("dotypos_failed");
      expect(await readBooking()).toEqual({
        ...forced,
        reservationState: "cancellation_failed",
      });

      await Effect.runPromise(
        db
          .update(workspaceReservations)
          .set({ failureCode: "renamed_code" })
          .where(eq(workspaceReservations.id, reservation.id))
      );
      // The payment is no longer pending, so the retry needs no force.
      expect((await makeCancellation().cancel(input)).outcome).toBe(
        "cancelled"
      );
      expect(await readBooking()).toEqual({
        ...forced,
        reservationState: "cancelled",
      });
    });

    test("rolls back a claim when audit append fails and refuses reads when access logging fails", async () => {
      const { reservation, invoice } =
        await requireKit().issueReservationInvoice();
      const input = await cancellationInput(reservation.id);
      const { cancelFailure, cancelReservation, readAudit } =
        makeCancellation();
      await requireKit().query(
        "alter table reservation_audit_events add constraint reject_test_claim check (false) not valid"
      );
      try {
        expect((await cancelFailure(input)).reason).toBe("claim_failed");
        expect(cancelReservation).not.toHaveBeenCalled();
        expect(await readState(reservation.id, invoice.id)).toEqual({
          reservation: "confirmed",
          cancellations: [],
        });
      } finally {
        await requireKit().query(
          "alter table reservation_audit_events drop constraint reject_test_claim"
        );
      }

      await requireKit().query(
        "alter table reservation_audit_accesses add constraint reject_test_access check (false) not valid"
      );
      try {
        await expect(
          readAudit({ actor: input.actor, reservationId: reservation.id })
        ).rejects.toThrow();
      } finally {
        await requireKit().query(
          "alter table reservation_audit_accesses drop constraint reject_test_access"
        );
      }
    });

    test("rolls back the completed cancellation and its invoice when the completion event cannot append", async () => {
      const { reservation, invoice } =
        await requireKit().issueReservationInvoice();
      const input = await cancellationInput(reservation.id);
      const { cancelFailure, readAudit } = makeCancellation();
      await requireKit().query(
        "alter table reservation_audit_events add constraint reject_test_completion check (reason <> 'cancellation_completed') not valid"
      );
      try {
        expect((await cancelFailure(input)).reason).toBe("record_failed");
        expect(await readState(reservation.id, invoice.id)).toEqual({
          reservation: "cancellation_failed",
          cancellations: [],
        });
        const page = await readAudit({
          actor: input.actor,
          reservationId: reservation.id,
        });
        expect(page?.events.map(({ reason }) => reason)).toEqual([
          "local_cancellation_failed",
          "operator_cancellation",
        ]);
      } finally {
        await requireKit().query(
          "alter table reservation_audit_events drop constraint reject_test_completion"
        );
      }
    });

    test("PostgreSQL rejects updates, deletions, and truncation of both audit records", async () => {
      for (const table of [
        "reservation_audit_events",
        "reservation_audit_accesses",
      ]) {
        for (const statement of [
          `update ${table} set source = 'admin-ui' where false`,
          `delete from ${table} where false`,
          `truncate ${table} cascade`,
        ]) {
          await expect(requireKit().query(statement)).rejects.toMatchObject({
            code: "23514",
          });
        }
      }
    });

    test("bounds reads to 100 events and continues with the next event", async () => {
      const { reservation } = await requireKit().createPaidReservation();
      const { actor } = await cancellationInput(reservation.id);
      await requireKit().query(
        `insert into reservation_audit_events (
          id, reservation_id, actor_account_id, source, before_state, after_state,
          reason, occurred_at, correlation_id
        )
        select gen_random_uuid(), $1, $2, 'dhw-cli', 'cancelled', 'confirmed',
          'operator_restoration', now() - sequence * interval '1 second', gen_random_uuid()
        from generate_series(1, 101) as sequence`,
        [reservation.id, actor.administrator.accountId]
      );
      const { readAudit } = makeCancellation();
      const first = await readAudit({ actor, reservationId: reservation.id });
      assert(first, "Expected first audit page");
      expect(first.events).toHaveLength(100);
      const last = first.events.at(-1);
      assert(last, "Expected last audit event");
      expect(first.nextBefore).toBe(last.id);
      assert(first.nextBefore, "Expected nextBefore cursor");
      const next = await readAudit({
        actor,
        reservationId: reservation.id,
        before: first.nextBefore,
      });
      assert(next, "Expected second audit page");
      expect(next.events).toHaveLength(1);
      expect(next.nextBefore).toBeNull();
      expect(
        new Set([...first.events, ...next.events].map(({ id }) => id)).size
      ).toBe(101);

      const other = await requireKit().createPaidReservation();
      expect(
        await readAudit({
          actor,
          reservationId: other.reservation.id,
          before: first.nextBefore,
        })
      ).toBeNull();
      expect(
        await requireKit().query(
          "select id from reservation_audit_accesses where reservation_id = $1",
          [other.reservation.id]
        )
      ).toEqual([]);
    });

    test("an unreadable invoice stops the cancellation before the provider call", async () => {
      const { invoice, reservation } =
        await requireKit().issueReservationInvoice();
      const { cancelFailure, cancelReservation } = makeCancellation({
        decryptionKeyFails: true,
      });

      const failure = await cancelFailure(
        await cancellationInput(reservation.id)
      );

      expect(failure.reason).toBe("invoice_unavailable");
      expect(cancelReservation).not.toHaveBeenCalled();
      expect(await readState(reservation.id, invoice.id)).toEqual({
        reservation: "confirmed",
        cancellations: [],
      });
    });

    test("refuses consequences the operator did not confirm, before the provider call", async () => {
      const { invoice, reservation } =
        await requireKit().issueReservationInvoice();
      const { cancelFailure, cancelReservation } = makeCancellation();

      const failure = await cancelFailure(
        await cancellationInput(reservation.id, {
          invoice: false,
          customerNotice: false,
        })
      );

      expect(failure).toMatchObject({
        code: "not_cancellable",
        reason: "confirmation_stale",
      });
      expect(cancelReservation).not.toHaveBeenCalled();
      expect((await readState(reservation.id, invoice.id)).reservation).toBe(
        "confirmed"
      );
    });

    test("an invoice issued just before the claim refuses a cancellation confirmed without it", async () => {
      const paid = await requireKit().createPaidReservation();
      let issuedId: string | undefined;
      const { cancelFailure, cancelReservation } = makeCancellation({
        // Issued and committed on its own connection once the operator's
        // reservation read is done, as a concurrent fulfillment would.
        beforeClaim: Effect.promise(() =>
          Effect.runPromise(paid.issueInvoice())
        ).pipe(
          Effect.flatMap(({ invoice }) =>
            Effect.sync(() => {
              issuedId = invoice.id;
            })
          )
        ),
      });

      const failure = await cancelFailure(
        await cancellationInput(paid.reservation.id, {
          invoice: false,
          customerNotice: false,
        })
      );

      expect(failure).toMatchObject({
        code: "not_cancellable",
        reason: "confirmation_stale",
      });
      expect(cancelReservation).not.toHaveBeenCalled();
      expect(await readState(paid.reservation.id, issuedId)).toEqual({
        reservation: "confirmed",
        cancellations: [],
      });
    });

    test("an invoice issued while the claim is being checked waits for it and is refused", async () => {
      const paid = await requireKit().createPaidReservation();
      let issuance: Promise<unknown> | undefined;
      const { cancel } = makeCancellation({
        afterClaim: Effect.promise(async () => {
          issuance = Effect.runPromise(Effect.flip(paid.issueInvoice()));
          await waitForPostgresLockWaiter(
            requireTestDatabase(testDatabase).pool,
            {
              condition: "locktype = 'transactionid'",
              description: "the invoice issuance waiting for the claim",
            }
          );
        }),
      });

      const result = await cancel(
        await cancellationInput(paid.reservation.id, {
          invoice: false,
          customerNotice: false,
        })
      );

      expect(result).toMatchObject({ outcome: "cancelled", invoice: null });
      expect(await issuance).toMatchObject({
        _tag: "InvoiceEligibilityError",
        reason: "reservation_cancelled",
      });
      expect(
        await requireKit().query(
          "select id from invoices where workspace_reservation_id = $1",
          [paid.reservation.id]
        )
      ).toEqual([]);
    });

    test("issuance refuses once the reservation's cancellation is claimed", async () => {
      const paid = await requireKit().createPaidReservation();
      let refusal: unknown;
      const { cancel } = makeCancellation({
        duringProviderCancel: Effect.flip(paid.issueInvoice()).pipe(
          Effect.flatMap((error) =>
            Effect.sync(() => {
              refusal = error;
            })
          ),
          Effect.orDie
        ),
      });

      const result = await cancel(await cancellationInput(paid.reservation.id));

      expect(refusal).toMatchObject({
        _tag: "InvoiceEligibilityError",
        reason: "reservation_cancelled",
      });
      expect(result).toMatchObject({ outcome: "cancelled", invoice: null });
    });

    test("an already cancelled reservation answers already_cancelled without touching its invoice", async () => {
      const { invoice, reservation } =
        await requireKit().issueReservationInvoice();
      const verdicts: AdministrationVerdict[] = [];
      const first = makeCancellation();
      await first.cancel(
        await cancellationInput(reservation.id),
        undefined,
        verdicts
      );
      const replay = makeCancellation();

      const result = await replay.cancel(
        await cancellationInput(reservation.id),
        undefined,
        verdicts
      );

      expect(verdicts).toEqual(["changed", "unchanged"]);

      expect(result).toEqual({
        outcome: "already_cancelled",
        email: "not_requested",
        invoice: null,
      });
      expect(replay.cancelReservation).not.toHaveBeenCalled();
      expect(
        (await readState(reservation.id, invoice.id)).cancellations
      ).toHaveLength(1);
    });
  }
);

describe.skipIf(!testDatabase)(
  "Reservation restore with its cancelled invoice on disposable Postgres",
  () => {
    const cancelWithInvoice = async (
      options: Parameters<
        ReturnType<typeof requireKit>["issueReservationInvoice"]
      >[0] = {}
    ) => {
      const issued = await requireKit().issueReservationInvoice(options);
      await makeCancellation().cancel(
        await cancellationInput(issued.reservation.id)
      );
      return issued;
    };

    const expectReplacement = async (
      reservationId: WorkspaceReservationId,
      cancelled: { readonly id: string; readonly invoiceNumber: string }
    ) => {
      const chain = await readInvoiceChain(reservationId);
      expect(chain).toHaveLength(2);
      const replacement = chain.find(({ id }) => id !== cancelled.id);
      assert(replacement, "Expected replacement invoice in chain");
      expect(replacement.replaces_invoice_id).toBe(cancelled.id);
      expect(replacement.invoice_number).not.toBe(cancelled.invoiceNumber);
      return replacement;
    };

    test("reissues an invoice whose buyer was frozen at payment through paid fulfillment's issuance; its credit note stays", async () => {
      const { invoice, reservation } = await cancelWithInvoice({
        billing: requestedInvoice,
      });
      const creditNotes = await readCreditNotes(invoice.id);
      const { billingUpdates, delivered, enqueue, plan, restore } =
        makeRestoration();

      expect(await plan(reservation.id)).toMatchObject({
        kind: "reissue",
        origin: "payment",
      });
      const result = await restore(reservation.id);

      const replacement = await expectReplacement(reservation.id, invoice);
      expect(result).toEqual({
        outcome: "restored",
        email: "not_requested",
        access: "not_needed",
        invoice: {
          outcome: "issued",
          invoiceId: replacement.id,
          invoiceNumber: replacement.invoice_number,
        },
      });
      expect(delivered).toHaveBeenCalledTimes(1);
      expect(billingUpdates).toHaveBeenCalledTimes(1);
      expect(enqueue).not.toHaveBeenCalled();
      expect(await readCreditNotes(invoice.id)).toEqual(creditNotes);
      expect(
        (await readState(reservation.id, invoice.id)).cancellations
      ).toEqual([{ cause: "reservation_cancellation", source: "dhw-cli" }]);

      // A rerun finds the replacement live and issues nothing more.
      expect(await restore(reservation.id)).toMatchObject({
        outcome: "already_confirmed",
        invoice: null,
      });
      expect(await readInvoiceChain(reservation.id)).toHaveLength(2);
      expect(await plan(reservation.id)).toEqual({ kind: "not_owed" });
    });

    test("reissues a post-order invoice to the cancelled invoice's buyer and sends it once", async () => {
      // No invoice was asked for at payment: the cancelled one was requested
      // after the order.
      const { invoice, reservation } = await cancelWithInvoice();
      const cancelled = await readLatestInvoice(reservation.id);
      const { billingUpdates, delivered, enqueue, plan, restore } =
        makeRestoration();

      expect(await plan(reservation.id)).toMatchObject({
        kind: "reissue",
        origin: "post_order",
      });
      const result = await restore(reservation.id);

      const replacement = await expectReplacement(reservation.id, invoice);
      expect(result).toMatchObject({
        outcome: "restored",
        invoice: {
          outcome: "issued",
          invoiceId: replacement.id,
          invoiceNumber: replacement.invoice_number,
        },
      });
      const reissued = await readLatestInvoice(reservation.id);
      assert(cancelled, "Expected cancelled invoice");
      expect(reissued?.id).toBe(replacement.id);
      expect(reissued?.document.buyer).toEqual(cancelled.document.buyer);
      expect(delivered).toHaveBeenCalledTimes(1);
      // Dotypos takes the buyer before the invoice commits it.
      expect(billingUpdates).toHaveBeenCalledTimes(1);
      expect(enqueue).not.toHaveBeenCalled();
    });

    test("an unreadable cancelled invoice makes the preview promise none and the restore report not_issued", async () => {
      const { reservation } = await cancelWithInvoice();
      const { delivered, plan, restore } = makeRestoration({
        decryptionKeyFails: true,
      });

      expect(await plan(reservation.id)).toEqual({ kind: "unreadable" });
      expect(await restore(reservation.id)).toMatchObject({
        outcome: "restored",
        invoice: {
          outcome: "not_issued",
          invoiceId: null,
          invoiceNumber: null,
        },
      });
      expect((await readState(reservation.id)).reservation).toBe("confirmed");
      expect(delivered).not.toHaveBeenCalled();
      expect(await readInvoiceChain(reservation.id)).toHaveLength(1);
    });

    test("issues nothing for a reservation without an invoice, or whose invoice is still live", async () => {
      const unbilled = await requireKit().createPaidReservation();
      await makeCancellation().cancel(
        await cancellationInput(unbilled.reservation.id)
      );
      // Cancelled before invoices were cancelled with reservations: the
      // reservation is cancelled while its invoice stays live.
      const { invoice, reservation } =
        await requireKit().issueReservationInvoice();
      await requireKit().query(
        "update workspace_reservations set reservation_state = 'cancelled', reservation_cancelled_at = now(), cancellation_cause = 'operator' where id = $1",
        [reservation.id]
      );
      const { delivered, restore } = makeRestoration();

      expect(await restore(unbilled.reservation.id)).toMatchObject({
        outcome: "restored",
        invoice: null,
      });
      expect(await restore(reservation.id)).toMatchObject({
        outcome: "restored",
        invoice: null,
      });
      expect(delivered).not.toHaveBeenCalled();
      expect(await readInvoiceChain(unbilled.reservation.id)).toEqual([]);
      expect(
        (await readInvoiceChain(reservation.id)).map(({ id }) => id)
      ).toEqual([invoice.id]);
    });

    test("issues nothing for an invoice an administrator cancelled on its own", async () => {
      const { invoice, reservation } =
        await requireKit().issueReservationInvoice();
      await requireKit().run(
        requireKit().cancel({
          invoiceId: invoice.id,
          actor: await requireKit().makeActor(`invoice-cancel-${invoice.id}`),
        })
      );
      await makeCancellation().cancel(await cancellationInput(reservation.id));
      const { delivered, plan, restore } = makeRestoration();

      expect(await plan(reservation.id)).toEqual({ kind: "not_owed" });
      expect(await restore(reservation.id)).toMatchObject({
        outcome: "restored",
        invoice: null,
      });
      expect(delivered).not.toHaveBeenCalled();
      expect(await readInvoiceChain(reservation.id)).toHaveLength(1);
    });

    test("a failed reissue of a payment invoice keeps the restore and queues it for the paid-fulfillment retry", async () => {
      const { invoice, reservation } = await cancelWithInvoice({
        billing: requestedInvoice,
      });
      const failing = makeRestoration({ billingUpdateFails: true });

      const result = await failing.restore(reservation.id);

      expect(result).toEqual({
        outcome: "restored",
        email: "not_requested",
        access: "not_needed",
        invoice: { outcome: "retrying", invoiceId: null, invoiceNumber: null },
      });
      expect((await readState(reservation.id)).reservation).toBe("confirmed");
      expect(failing.enqueue.mock.calls).toEqual([
        [{ orderId: reservation.id, replacesInvoiceId: invoice.id }],
      ]);
      expect(await readInvoiceChain(reservation.id)).toHaveLength(1);

      // The replacement is still owed, so a rerun of the restore issues it.
      const retry = makeRestoration();
      expect(await retry.restore(reservation.id)).toMatchObject({
        outcome: "already_confirmed",
        invoice: { outcome: "issued" },
      });
      expect(retry.delivered).toHaveBeenCalledTimes(1);
      await expectReplacement(reservation.id, invoice);
    });

    test("a failed reissue of a post-order invoice keeps the restore, isn't queued, and a rerun issues it", async () => {
      const { invoice, reservation } = await cancelWithInvoice();
      const failing = makeRestoration({ billingUpdateFails: true });

      expect(await failing.restore(reservation.id)).toMatchObject({
        outcome: "restored",
        invoice: { outcome: "failed", invoiceId: null, invoiceNumber: null },
      });
      expect((await readState(reservation.id)).reservation).toBe("confirmed");
      // The paid-fulfillment queue issues only from billing frozen at payment.
      expect(failing.enqueue).not.toHaveBeenCalled();

      const retry = makeRestoration();
      expect(await retry.restore(reservation.id)).toMatchObject({
        outcome: "already_confirmed",
        invoice: { outcome: "issued" },
      });
      expect(retry.delivered).toHaveBeenCalledTimes(1);
      await expectReplacement(reservation.id, invoice);
    });
  }
);

describe.skipIf(!testDatabase)(
  "Reservation cancellation against late-payment recovery on disposable Postgres",
  () => {
    const db = () => requireTestDatabase(testDatabase).db;

    /** A cancellation another claim started that Dotypos refused or that stalled. */
    type StoppedRelease = {
      readonly state: "cancellation_failed" | "cancelling";
      readonly cause: ReservationCancellationCause;
    };

    /**
     * A reservation whose card payment arrived after its payment window
     * expired, with that payment's recovery in the given state. The
     * reservation is held unless `release` names a release that stopped short.
     */
    const insertLatePayment = async (
      recovery: {
        readonly state: "pending" | "processing";
        readonly claimedAt?: Temporal.Instant;
      },
      release?: StoppedRelease
    ) => {
      const reservation = await Effect.runPromise(
        workspaceFixtures(db()).reservation(
          release
            ? {
                stage: { reservation: release.state, payment: "expired" },
                overrides: {
                  cancellationCause: release.cause,
                  updatedAt: Temporal.Now.instant().subtract({ hours: 1 }),
                },
              }
            : {
                stage: { reservation: "held", payment: "expired" },
                overrides: {
                  reservationHoldExpiresAt: Temporal.Now.instant().add({
                    minutes: 30,
                  }),
                },
              }
        )
      );
      const paymentAttemptId = paymentAttemptIdSchema.make(
        `late-${crypto.randomUUID()}`
      );
      await Effect.runPromise(
        db()
          .insert(paymentAttempts)
          .values({
            id: paymentAttemptId,
            orderId: standaloneReservationOrderId(reservation.id),
            workspaceReservationId: reservation.id,
            provider: "nexi",
            providerOrderId: NexiOrderIdSchema.make(
              `order-${paymentAttemptId}`
            ),
            state: "expired",
            ...unpaidOutcomeColumns("abandoned"),
            amountValue: 29_000,
            amountExponent: 2,
            currency: "CZK",
          })
      );
      await Effect.runPromise(
        db()
          .update(workspaceReservations)
          .set({ activePaymentAttemptId: paymentAttemptId })
          .where(eq(workspaceReservations.id, reservation.id))
      );
      await Effect.runPromise(
        db()
          .insert(latePaymentRecoveries)
          .values({
            paymentAttemptId,
            workspaceReservationId: reservation.id,
            providerStatus: "EXECUTED",
            state: recovery.state,
            originalDotyposReservationId: requireValue(
              reservation.dotyposReservationId,
              "held reservation's Dotypos ID"
            ),
            verifiedPaidAt: Temporal.Now.instant(),
            claimedAt: recovery.claimedAt ?? null,
          })
      );
      return { reservationId: reservation.id, paymentAttemptId };
    };

    const readLatePayment = async (input: {
      readonly reservationId: WorkspaceReservationId;
      readonly paymentAttemptId: string;
    }) => {
      const [reservation] = await Effect.runPromise(
        db()
          .select()
          .from(workspaceReservations)
          .where(eq(workspaceReservations.id, input.reservationId))
      );
      const [attempt] = await Effect.runPromise(
        db()
          .select()
          .from(paymentAttempts)
          .where(eq(paymentAttempts.id, input.paymentAttemptId))
      );
      const [recovery] = await Effect.runPromise(
        db()
          .select()
          .from(latePaymentRecoveries)
          .where(
            eq(latePaymentRecoveries.paymentAttemptId, input.paymentAttemptId)
          )
      );
      return {
        reservation: requireValue(reservation, "reservation"),
        attempt: requireValue(attempt, "late payment attempt"),
        recovery: requireValue(recovery, "late-payment recovery"),
      };
    };

    const expectUntouched = async (
      order: Awaited<ReturnType<typeof insertLatePayment>>,
      recoveryState: "pending" | "processing"
    ) => {
      const after = await readLatePayment(order);
      expect(after.reservation).toMatchObject({
        reservationState: "held",
        cancellationCause: null,
        paymentState: "expired",
      });
      expect(after.attempt).toMatchObject({
        state: "expired",
        refundState: "not_required",
      });
      expect(after.recovery).toMatchObject({
        state: recoveryState,
        completedAt: null,
      });
    };

    test("a cancellation without force refunds a pending late-payment recovery in its claim", async () => {
      const order = await insertLatePayment({ state: "pending" });
      let duringProviderCancel:
        | Awaited<ReturnType<typeof readLatePayment>>
        | undefined;
      const { cancel, cancelReservation } = makeCancellation({
        duringProviderCancel: Effect.promise(async () => {
          duringProviderCancel = await readLatePayment(order);
        }),
      });

      expect(
        await cancel(await cancellationInput(order.reservationId))
      ).toMatchObject({ outcome: "cancelled" });

      // The claim had committed the refund before Dotypos was asked to cancel.
      expect(duringProviderCancel?.recovery.state).toBe("refund_required");
      expect(cancelReservation).toHaveBeenCalledTimes(1);
      const after = await readLatePayment(order);
      expect(after.recovery).toMatchObject({
        state: "refund_required",
        failureCode: latePaymentAfterRequestedCancellationFailureCode,
        recoveredDotyposReservationId: null,
      });
      expect(after.recovery.completedAt).not.toBeNull();
      expect(after.attempt).toMatchObject({
        state: "paid",
        refundState: "required",
      });
      expect(after.reservation).toMatchObject({
        reservationState: "cancelled",
        cancellationCause: "operator",
        paymentState: "paid",
      });
    });

    test("owes what staff confirmed of a late payment still being recovered", async () => {
      const order = await insertLatePayment({ state: "pending" });
      const facts = await readPaymentFacts(order.reservationId);
      const late = { value: 29_000, exponent: 2, currency: "CZK" };
      expect(facts.amounts).toMatchObject([{ paid: late, toReturn: late }]);

      expect(
        await makeCancellation().cancel({
          ...(await cancellationInput(order.reservationId)),
          confirmedFactsVersion: await readFactsVersion(order.reservationId),
        })
      ).toMatchObject({ outcome: "cancelled" });

      expect((await readLatePayment(order)).attempt).toMatchObject({
        state: "paid",
        refundState: "required",
        amountValue: late.value,
      });
    });

    test.each([
      [
        "a hold release Dotypos refused",
        { state: "cancellation_failed", cause: "hold_expired" },
      ],
      [
        "a superseded checkout's stalled cancellation",
        { state: "cancelling", cause: "checkout_superseded" },
      ],
    ] as const)(
      "an operator who cancels %s records the cancellation as theirs and refunds the late payment",
      async (_, release) => {
        const order = await insertLatePayment({ state: "pending" }, release);
        const { cancel, cancelReservation } = makeCancellation();

        expect(
          await cancel(await cancellationInput(order.reservationId))
        ).toMatchObject({ outcome: "cancelled" });

        expect(cancelReservation).toHaveBeenCalledTimes(1);
        const after = await readLatePayment(order);
        // Recovery and payment settlement read the operator here, so a later
        // late payment is refunded instead of booking the reservation again.
        expect(after.reservation).toMatchObject({
          reservationState: "cancelled",
          cancellationCause: "operator",
        });
        expect(after.recovery).toMatchObject({
          state: "refund_required",
          failureCode: latePaymentAfterRequestedCancellationFailureCode,
        });
        expect(after.attempt).toMatchObject({
          state: "paid",
          refundState: "required",
        });
      }
    );

    test("a claim that rolls back keeps the pending recovery unrefunded", async () => {
      const order = await insertLatePayment({ state: "pending" });
      const { cancel, cancelReservation } = makeCancellation({
        afterClaim: Effect.die(
          "The claim's transaction fails after the claim."
        ),
      });

      await expect(
        cancel(await cancellationInput(order.reservationId))
      ).rejects.toThrow();

      expect(cancelReservation).not.toHaveBeenCalled();
      await expectUntouched(order, "pending");
    });

    test.each([
      ["freshly", () => Temporal.Now.instant()],
      [
        "past its claim timeout",
        () => Temporal.Now.instant().subtract({ hours: 24 }),
      ],
    ] as const)(
      "refuses while a recovery run holds the late payment %s, with or without force",
      async (_, claimedAt) => {
        const order = await insertLatePayment({
          state: "processing",
          claimedAt: claimedAt(),
        });
        const { cancelFailure, cancelReservation } = makeCancellation();

        for (const force of [false, true]) {
          const failure = await cancelFailure({
            ...(await cancellationInput(order.reservationId)),
            force,
          });
          expect(failure).toMatchObject({
            _tag: "ReservationAdministrationError",
            code: "not_cancellable",
            reason: "late_payment_recovery_in_progress",
          });
        }

        expect(cancelReservation).not.toHaveBeenCalled();
        await expectUntouched(order, "processing");
      }
    );
  }
);

describe.skipIf(!testDatabase)(
  "A delivery report around a cancellation on disposable Postgres",
  () => {
    test("records the delivery of a cancelled booking and invoices nothing, until the booking is restored", async () => {
      const resent = await createResentReservation();
      const before = await readDelivery(resent.reservationId);
      await makeCancellation().cancel(
        await cancellationInput(resent.reservationId)
      );
      const reports = makeDeliveryReports();

      expect(await reports.report(resent)).toBe("applied");
      expect(await reports.report(resent)).toEqual({
        ignored: "reservation_already_fulfilled",
      });

      expect(await readDelivery(resent.reservationId)).toEqual({
        reservation_state: "cancelled",
        fulfillment_state: "fulfilled",
        fulfilled_at: before?.fulfilled_at ?? null,
      });
      expect(reports.billingUpdates).not.toHaveBeenCalled();
      expect(reports.delivered).not.toHaveBeenCalled();
      expect(await readInvoiceChain(resent.reservationId)).toEqual([]);

      // The provider won't report again, so the restore issues the invoice.
      const { billingUpdates, delivered, restore } = makeRestoration();
      const result = await restore(resent.reservationId);

      const [invoice, ...others] = await readInvoiceChain(resent.reservationId);
      assert(invoice, "Expected the restored booking's invoice");
      expect(others).toEqual([]);
      expect(result).toMatchObject({
        outcome: "restored",
        invoice: {
          outcome: "issued",
          invoiceId: invoice.id,
          invoiceNumber: invoice.invoice_number,
        },
      });
      expect(billingUpdates).toHaveBeenCalledTimes(1);
      expect(delivered).toHaveBeenCalledTimes(1);
      expect(await readDelivery(resent.reservationId)).toEqual({
        reservation_state: "confirmed",
        fulfillment_state: "fulfilled",
        fulfilled_at: before?.fulfilled_at ?? null,
      });

      expect(await restore(resent.reservationId)).toMatchObject({
        outcome: "already_confirmed",
        invoice: null,
      });
      expect(await readInvoiceChain(resent.reservationId)).toHaveLength(1);
    });

    test("a restored booking reports a failed invoice, and a rerun of the restore issues it", async () => {
      const resent = await createResentReservation();
      await makeCancellation().cancel(
        await cancellationInput(resent.reservationId)
      );
      await makeDeliveryReports().report(resent);

      expect(
        await makeRestoration({ billingUpdateFails: true }).restore(
          resent.reservationId
        )
      ).toMatchObject({
        outcome: "restored",
        invoice: { outcome: "failed", invoiceId: null, invoiceNumber: null },
      });
      expect(
        await makeRestoration().restore(resent.reservationId)
      ).toMatchObject({
        outcome: "already_confirmed",
        invoice: { outcome: "issued" },
      });
      expect(await readInvoiceChain(resent.reservationId)).toHaveLength(1);
    });

    test("a restored booking that was never delivered is not invoiced yet", async () => {
      const resent = await createResentReservation();
      await requireKit().query(
        "update workspace_reservations set fulfillment_state = 'failed', fulfilled_at = null, fulfillment_failed_at = now(), fulfillment_failure_code = 'fulfillment_email_failed', fulfillment_email_failed = true where id = $1",
        [resent.reservationId]
      );
      await makeCancellation().cancel(
        await cancellationInput(resent.reservationId)
      );
      const { billingUpdates, restore } = makeRestoration();

      expect(await restore(resent.reservationId)).toMatchObject({
        outcome: "restored",
        invoice: null,
      });
      expect(billingUpdates).not.toHaveBeenCalled();
    });

    test("a report that waits for the cancellation's claim lets the cancellation finish", async () => {
      const resent = await createResentReservation();
      const reports = makeDeliveryReports();
      let reported: ReturnType<typeof reports.report> | undefined;
      const { cancel } = makeCancellation({
        afterClaim: Effect.promise(async () => {
          reported = reports.report(resent);
          await waitForPostgresLockWaiter(
            requireTestDatabase(testDatabase).pool,
            {
              condition: "locktype = 'transactionid'",
              description: "the delivery report waiting for the claim",
            }
          );
        }),
        duringProviderCancel: Effect.promise(async () => {
          await reported;
        }),
      });

      expect(
        await cancel(await cancellationInput(resent.reservationId))
      ).toMatchObject({ outcome: "cancelled", invoice: null });
      expect(await reported).toBe("applied");
      expect(await readDelivery(resent.reservationId)).toMatchObject({
        reservation_state: "cancelled",
        fulfillment_state: "fulfilled",
      });
      expect(reports.billingUpdates).not.toHaveBeenCalled();
      expect(await readInvoiceChain(resent.reservationId)).toEqual([]);
    });

    test("a cancellation that lands while the invoice is being issued stops it without an error", async () => {
      const resent = await createResentReservation();
      const input = await cancellationInput(resent.reservationId);
      const reports = makeDeliveryReports({
        duringBillingUpdate: Effect.promise(async () => {
          await makeCancellation().cancel(input);
        }),
      });

      expect(await reports.report(resent)).toBe("applied");
      expect(await readDelivery(resent.reservationId)).toMatchObject({
        reservation_state: "cancelled",
        fulfillment_state: "fulfilled",
      });
      expect(reports.delivered).not.toHaveBeenCalled();
      expect(await readInvoiceChain(resent.reservationId)).toEqual([]);
    });
  }
);
