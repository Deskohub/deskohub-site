import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { DotyposService } from "@deskohub/dotypos";
import {
  safePaymentAttemptSelection,
  safeReservationSelection,
} from "@deskohub/workspace-backend/features/administration/administration-read-core";
import { getAdministrationReservationStatus } from "@deskohub/workspace-backend/features/administration/reservation-status";
import { reservationStatusCondition } from "@deskohub/workspace-backend/features/administration/reservation-status-condition";
import { reconcileStalledPaidFulfillments } from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/paid-fulfillment-reconciliation";
import { LatePaymentMoneyService } from "@deskohub/workspace-backend/features/checkout/backend/payment/late-payment-money.service";
import { reconcileLatePayments } from "@deskohub/workspace-backend/features/checkout/backend/payment/late-payment-reconciliation";
import {
  type NexiMoneyAnswer,
  nexiAnswering,
  nexiMoneyAnswers,
} from "@deskohub/workspace-backend/features/checkout/backend/payment/nexi-order-answers.test-utils";
import { PaymentRefundService } from "@deskohub/workspace-backend/features/checkout/backend/payment/payment-refund.service";
import { ProviderPaymentFinalizationService } from "@deskohub/workspace-backend/features/checkout/backend/payment/provider-payment-finalization.service";
import { unpaidOutcomeColumns } from "@deskohub/workspace-backend/features/checkout/backend/payment/unpaid-outcome";
import {
  isProviderPaymentAttempt,
  PaymentAttemptRepository,
} from "@deskohub/workspace-backend/features/checkout/backend/repositories/payment-attempt.repository";
import { PaymentRefundRepository } from "@deskohub/workspace-backend/features/checkout/backend/repositories/payment-refund.repository";
import {
  nextUnreportedPayments,
  UnreportedPaymentRepository,
} from "@deskohub/workspace-backend/features/checkout/backend/repositories/unreported-payment.repository";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { and, eq } from "drizzle-orm";
import { Effect, Layer, Schema } from "effect";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import {
  latePaymentRecoveries,
  type PaymentAttemptUnpaidOutcome,
  paymentAttempts,
  reservationPaymentWindows,
  webhookEvents,
  workspaceReservations,
} from "@/db/schema";
import { AccountingDocumentSnapshots } from "@/features/accounting/backend/accounting-document-snapshots";
import { recordCheckoutAnalytics } from "@/features/checkout/backend/analytics/checkout-analytics.service.mock";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import { WorkspaceAvailabilityService } from "@/features/reservation/backend/workspace-availability.service";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import { standaloneReservationOrderId } from "@/features/reservation/reservation-order-id.test-utils";
import { unusedTeamTableHolds } from "@/features/team-table/backend/team-table-services.test-utils";
import { makeMemoryQueue } from "@/shared/backend/queue/memory-queue.test-utils";
import {
  QueueMessageSendError,
  QueuePublisher,
} from "@/shared/backend/queue/queue-publisher";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { FioPollWake } from "../fio/fio-poll-wake.service";
import { FulfillmentLedger } from "../fulfillment/fulfillment-ledger.repository";
import { PaidFulfillmentQueueService } from "../fulfillment/paid-fulfillment-queue.service";
import { ReservationFulfillment } from "../fulfillment/reservation-fulfillment.service";
import { holdReleaseDotypos } from "../holds/hold-release-dotypos.test-utils";
import { UnpaidHoldRelease } from "../holds/unpaid-hold-release.service";
import { LatePaymentRecoveryRepository } from "../repositories/late-payment-recovery.repository";
import { PaymentLifecycleRepository } from "../repositories/payment-lifecycle.repository";
import { QrPaymentRepository } from "../repositories/qr-payment.repository";
import { WorkspaceTableAssignmentService } from "../reservation/workspace-table-assignment.service";
import { LatePaymentRecoveryService } from "./late-payment-recovery.service";
import {
  LatePaymentRecoveryQueueService,
  latePaymentRecoveryTopic,
} from "./late-payment-recovery-queue.service";
import { withReservationPaymentHandlers } from "./order-payment-handlers.test-utils";
import { PaymentProvidersFromNexi } from "./payment-providers";

const database = await createWorkspacePostgresSuiteDatabase("late_payments");
afterAll(() => database?.close());

const amount = { amountValue: 35_000, amountExponent: 2, currency: "CZK" };

const decodeRecoveryMessage = Schema.decodeUnknownSync(
  Schema.Struct({ paymentAttemptId: paymentAttemptIdSchema })
);

describe.skipIf(!database)("Late payments on disposable Postgres", () => {
  if (!database) return;
  const { db, pool, databasePool, layer } = requireTestDatabase(database);
  const run = <A>(effect: Effect.Effect<A, unknown>) =>
    Effect.runPromise(effect);

  const answers = new Map<
    string,
    NexiMoneyAnswer | "unreachable" | "unfinished"
  >();
  const lookups: string[] = [];
  let queue = makeMemoryQueue();
  let queueAvailable = true;
  const cancelReservation = mock(() => Effect.void);
  const fulfilled: string[] = [];

  beforeEach(async () => {
    answers.clear();
    lookups.length = 0;
    fulfilled.length = 0;
    queue = makeMemoryQueue();
    queueAvailable = true;
    cancelReservation.mockClear();
    // Each case sees only its own payments.
    await pool.query(
      "truncate webhook_events, payment_attempts, orders cascade"
    );
  });

  const services = () => {
    const publisher = Layer.effect(
      QueuePublisher,
      Effect.map(QueuePublisher, (memory) => ({
        publish: (message) =>
          queueAvailable
            ? memory.publish(message)
            : Effect.fail(new QueueMessageSendError({ topic: message.topic })),
      }))
    ).pipe(Layer.provide(queue.layer));
    const provider = PaymentProvidersFromNexi.pipe(
      Layer.provide(
        nexiAnswering((providerOrderId) => {
          lookups.push(providerOrderId);
          const answer = answers.get(providerOrderId) ?? "declined";
          if (answer === "unreachable")
            return { operations: [], unavailable: true };
          return answer === "unfinished"
            ? {
                operations: [
                  {
                    operationType: "AUTHORIZATION",
                    operationResult: "THREEDS_VALIDATED",
                  },
                ],
              }
            : nexiMoneyAnswers[answer];
        })
      )
    );
    // Confirms the booking as fulfillment does once Dotypos accepted it.
    const fulfillment = Layer.mock(ReservationFulfillment, {
      run: (id) =>
        db
          .update(workspaceReservations)
          .set({
            reservationState: "confirmed",
            fulfillmentState: "fulfilled",
            fulfilledAt: Temporal.Now.instant(),
          })
          .where(eq(workspaceReservations.id, id))
          .pipe(
            Effect.tap(() => Effect.sync(() => fulfilled.push(id))),
            Effect.asVoid,
            Effect.orDie
          ),
    });
    const collaborators = Layer.mergeAll(
      WorkspaceReservationRepository.Default,
      LatePaymentRecoveryRepository.Default,
      UnreportedPaymentRepository.Default,
      QrPaymentRepository.Default,
      FulfillmentLedger.Default,
      PaymentLifecycleRepository.Default.pipe(
        Layer.provide(Layer.mock(AccountingDocumentSnapshots, {}))
      ),
      PaidFulfillmentQueueService.Default.pipe(Layer.provide(publisher)),
      LatePaymentRecoveryQueueService.Default.pipe(Layer.provide(publisher)),
      fulfillment,
      recordCheckoutAnalytics().layer,
      provider,
      Layer.mock(FioPollWake, { wake: () => Effect.void })
    ).pipe(Layer.provideMerge(layer));
    const recovery = LatePaymentRecoveryService.Default.pipe(
      Layer.provide(unusedTeamTableHolds),
      Layer.provide(UnpaidHoldRelease.Default),
      Layer.provide(
        Layer.mergeAll(
          collaborators,
          LatePaymentMoneyService.Default.pipe(Layer.provide(collaborators)),
          WorkspaceDatabaseAdvisoryLock.makeLayer(databasePool),
          Layer.mock(
            DotyposService,
            holdReleaseDotypos({
              getReservationStatus: () => Effect.succeed("NEW" as const),
              cancelReservation,
            })
          ),
          // Without the accepted booking it can't be booked again.
          Layer.mock(AccountingDocumentSnapshots, {
            find: () => Effect.succeed(null),
          }),
          Layer.mock(WorkspaceAvailabilityService, {}),
          Layer.mock(WorkspaceTableAssignmentService, {})
        )
      )
    );
    const settling = withReservationPaymentHandlers(collaborators);
    const attempts = PaymentAttemptRepository.Default.pipe(
      Layer.provide(layer)
    );
    const finalization = ProviderPaymentFinalizationService.Default.pipe(
      Layer.provide(attempts),
      Layer.provide(settling)
    );
    const refunds = PaymentRefundService.Default.pipe(
      Layer.provide(PaymentRefundRepository.Default),
      Layer.provide(collaborators)
    );
    return Layer.mergeAll(settling, recovery, finalization, attempts, refunds);
  };

  /** Both jobs, as Cloud Scheduler runs them this many minutes from now. */
  const sweep = (minutesLater = 0) => {
    const now = Temporal.Now.instant().add({ minutes: minutesLater });
    return run(
      Effect.all({
        late: reconcileLatePayments({ now }),
        paid: reconcileStalledPaidFulfillments({ now, limit: 25 }),
      }).pipe(Effect.provide(services()))
    );
  };

  /** Runs every queued recovery; one that must wait fails, as its task would. */
  const deliverRecoveries = async () => {
    const outcomes: string[] = [];
    for (let next = queue.take(); next; next = queue.take()) {
      if (next.topic !== latePaymentRecoveryTopic.topic) continue;
      const message = decodeRecoveryMessage(next.message);
      outcomes.push(
        await run(
          LatePaymentRecoveryService.pipe(
            Effect.flatMap((service) => service.recover(message)),
            Effect.catch(() => Effect.succeed("waits" as const)),
            Effect.provide(services())
          )
        )
      );
    }
    return outcomes;
  };

  type AttemptState = "pending" | "failed" | "expired" | "paid";
  const insertAttempt = async (input: {
    readonly reservationId: WorkspaceReservationId;
    readonly state: AttemptState;
    readonly provider?: "nexi" | "fio";
    readonly failureCode?: string;
    readonly unpaidOutcome?: PaymentAttemptUnpaidOutcome;
  }) => {
    const id = paymentAttemptIdSchema.make(crypto.randomUUID());
    const provider = input.provider ?? "nexi";
    const longAgo = Temporal.Now.instant().subtract({
      minutes: input.state === "pending" ? 30 : 24 * 60 + 1,
    });
    await run(
      db.insert(paymentAttempts).values({
        id,
        orderId: standaloneReservationOrderId(input.reservationId),
        workspaceReservationId: input.reservationId,
        provider,
        providerOrderId: `order-${id}`,
        ...(provider === "nexi" && { securityToken: "synthetic-token" }),
        state: input.state,
        unpaidOutcome: input.unpaidOutcome,
        failureCode:
          input.state === "failed" || input.state === "expired"
            ? (input.failureCode ?? "fixture_ended")
            : null,
        createdAt: longAgo,
        updatedAt: longAgo,
        ...amount,
      })
    );
    return id;
  };

  const insertBooking = async (input: {
    readonly reservation?: "held" | "cancelled" | "cancelling" | "confirmed";
    readonly payment: "pending" | "failed" | "expired" | "paid";
    readonly holdMinutesLeft?: number;
  }) => {
    const held = input.reservation ?? "held";
    const reservation = await run(
      workspaceFixtures(db).reservation({
        stage: { reservation: held, payment: input.payment },
        overrides: {
          reservationHoldExpiresAt: Temporal.Now.instant().add({
            minutes: input.holdMinutesLeft ?? -5,
          }),
          ...(held === "cancelled" && {
            cancellationCause: "hold_expired" as const,
          }),
        },
      })
    );
    return reservation.id;
  };

  const activate = (id: WorkspaceReservationId, attemptId: string) =>
    run(
      db
        .update(workspaceReservations)
        .set({ activePaymentAttemptId: paymentAttemptIdSchema.make(attemptId) })
        .where(eq(workspaceReservations.id, id))
    );

  /** An own-hold card booking whose only card attempt ended unpaid. */
  const insertEndedCard = async (
    input: Omit<Parameters<typeof insertBooking>[0], "payment"> & {
      readonly state?: "failed" | "expired";
      readonly failureCode?: string;
      readonly unpaidOutcome?: PaymentAttemptUnpaidOutcome;
    } = {}
  ) => {
    const state = input.state ?? "expired";
    const reservationId = await insertBooking({ ...input, payment: state });
    const attemptId = await insertAttempt({
      reservationId,
      state,
      failureCode: input.failureCode,
      unpaidOutcome: input.unpaidOutcome,
    });
    await activate(reservationId, attemptId);
    return { reservationId, attemptId };
  };

  /** A booking payable by card or QR whose shared window closed. */
  const insertSharedWindow = async (
    input: Omit<Parameters<typeof insertBooking>[0], "payment"> & {
      readonly paidByQr?: boolean;
      readonly cardState?: AttemptState;
      readonly failureCode?: string;
      readonly unpaidOutcome?: PaymentAttemptUnpaidOutcome;
    } = {}
  ) => {
    const payment = input.paidByQr ? "paid" : "expired";
    const reservationId = await insertBooking({ ...input, payment });
    const attemptId = await insertAttempt({
      reservationId,
      state: input.cardState ?? "expired",
      failureCode: input.failureCode,
      unpaidOutcome: input.unpaidOutcome,
    });
    const qrAttemptId = await insertAttempt({
      reservationId,
      provider: "fio",
      state: input.paidByQr ? "paid" : "expired",
      failureCode: input.failureCode,
      unpaidOutcome: input.unpaidOutcome,
    });
    await run(
      db.insert(reservationPaymentWindows).values({
        orderId: standaloneReservationOrderId(reservationId),
        accountKey: "synthetic-account",
        expiresAt: Temporal.Now.instant().subtract({ minutes: 5 }),
        cardAttemptId: attemptId,
        qrAttemptId,
      })
    );
    await activate(reservationId, input.paidByQr ? qrAttemptId : attemptId);
    return { reservationId, attemptId, qrAttemptId };
  };

  const reportPaid = (attemptId: string) =>
    answers.set(`order-${attemptId}`, "captured");

  const read = async (payment: {
    readonly reservationId: WorkspaceReservationId;
    readonly attemptId: string;
  }) => {
    const id = paymentAttemptIdSchema.make(payment.attemptId);
    const [reservation] = await run(
      db
        .select({
          reservation: workspaceReservations.reservationState,
          payment: workspaceReservations.paymentState,
          active: workspaceReservations.activePaymentAttemptId,
        })
        .from(workspaceReservations)
        .where(eq(workspaceReservations.id, payment.reservationId))
    );
    const [attempt] = await run(
      db
        .select({
          attempt: paymentAttempts.state,
          refund: paymentAttempts.refundState,
        })
        .from(paymentAttempts)
        .where(eq(paymentAttempts.id, id))
    );
    const [recovery] = await run(
      db
        .select({ recovery: latePaymentRecoveries.state })
        .from(latePaymentRecoveries)
        .where(eq(latePaymentRecoveries.paymentAttemptId, id))
    );
    return {
      ...requireValue(reservation, "reservation"),
      ...requireValue(attempt, "attempt"),
      recovery: recovery?.recovery ?? null,
    };
  };

  /** What staff see of the booking, and whether their queue holds it. */
  const readStaffItem = async (id: WorkspaceReservationId) => {
    const isBooking = eq(workspaceReservations.id, id);
    const [row] = await run(
      db
        .select(safeReservationSelection)
        .from(workspaceReservations)
        .where(isBooking)
    );
    const queued = await run(
      db
        .select({ id: workspaceReservations.id })
        .from(workspaceReservations)
        .where(and(isBooking, reservationStatusCondition("needs_attention")))
    );
    const attempts = await run(
      db
        .select(safePaymentAttemptSelection)
        .from(paymentAttempts)
        .where(eq(paymentAttempts.workspaceReservationId, id))
    );
    return {
      queued: queued.length === 1,
      group: getAdministrationReservationStatus(requireValue(row, "row")).group,
      problems: attempts.flatMap(
        ({ unsettledProblem }) => unsettledProblem ?? []
      ),
    };
  };

  const confirmed = {
    reservation: "confirmed",
    payment: "paid",
    attempt: "paid",
    refund: "not_required",
  } as const;
  const refunded = {
    reservation: "cancelled",
    attempt: "paid",
    refund: "required",
    recovery: "refund_required",
  } as const;

  const startRecovery = (
    payment: {
      readonly reservationId: WorkspaceReservationId;
      readonly attemptId: string;
    },
    minutesAgo = 0
  ) =>
    run(
      LatePaymentRecoveryRepository.pipe(
        Effect.flatMap((recoveries) =>
          recoveries.start({
            paymentAttemptId: paymentAttemptIdSchema.make(payment.attemptId),
            workspaceReservationId: payment.reservationId,
            providerOperationId: "synthetic-operation",
            verifiedPaidAt: Temporal.Now.instant(),
          })
        ),
        Effect.provide(services())
      )
    ).then(() =>
      pool.query(
        "update late_payment_recoveries set updated_at = now() - make_interval(mins => $2) where payment_attempt_id = $1",
        [payment.attemptId, minutesAgo]
      )
    );

  /** A notification whose processing stopped this many minutes ago. */
  const insertUnsettledNotification = (
    attemptId: string,
    state: "failed" | "received" = "failed",
    minutesAgo = 3
  ) => {
    const eventId = crypto.randomUUID();
    const at = Temporal.Now.instant().subtract({ minutes: minutesAgo });
    return run(
      db.insert(webhookEvents).values({
        provider: "nexi",
        eventId,
        paymentAttemptId: paymentAttemptIdSchema.make(attemptId),
        providerOrderId: `order-${attemptId}`,
        receivedAt: at,
        updatedAt: at,
        state,
        errorCode:
          state === "failed" ? "nexi_webhook_verification_failed" : null,
      })
    );
  };

  describe("when no notification ever arrives", () => {
    test("confirms a booking whose card was charged after a declined result", async () => {
      const payment = await insertEndedCard({
        state: "failed",
        failureCode: "nexi_payment_failed",
        holdMinutesLeft: 20,
      });
      reportPaid(payment.attemptId);

      await sweep();

      expect(await deliverRecoveries()).toEqual(["recovered"]);
      expect(await read(payment)).toMatchObject({
        ...confirmed,
        recovery: "recovered",
      });
      expect(fulfilled).toEqual([payment.reservationId]);
    });

    test.each([
      ["own hold, before the release", insertEndedCard, "held"],
      ["shared window, before the release", insertSharedWindow, "held"],
      ["own hold, after the release", insertEndedCard, "cancelled"],
      ["shared window, after the release", insertSharedWindow, "cancelled"],
    ] as const)(
      "refunds a late card charge: %s",
      async (_name, insert, reservation) => {
        const payment = await insert({
          reservation,
          ...(reservation === "cancelled" && {
            ...unpaidOutcomeColumns("bank_step_unfinished"),
          }),
        });
        reportPaid(payment.attemptId);

        await sweep();

        expect(await deliverRecoveries()).toEqual(["refund_required"]);
        expect(await read(payment)).toMatchObject(refunded);
        expect(fulfilled).toEqual([]);
      }
    );

    test.each(["pending", "expired"] as const)(
      "refunds the %s card of a booking a QR transfer already paid and keeps the booking",
      async (cardState) => {
        const payment = await insertSharedWindow({
          reservation: "confirmed",
          paidByQr: true,
          cardState,
        });
        reportPaid(payment.attemptId);

        await sweep();
        await sweep(120);

        expect(await deliverRecoveries()).toEqual([]);
        expect(await read(payment)).toMatchObject({
          reservation: "confirmed",
          payment: "paid",
          active: payment.qrAttemptId,
          attempt: "paid",
          refund: "required",
        });
        expect(
          await read({ ...payment, attemptId: payment.qrAttemptId })
        ).toMatchObject({ attempt: "paid", refund: "not_required" });
      }
    );

    test("refunds an earlier try once a later one paid and keeps the booking", async () => {
      const reservationId = await insertBooking({
        reservation: "confirmed",
        payment: "paid",
      });
      const earlier = await insertAttempt({ reservationId, state: "failed" });
      const later = await insertAttempt({ reservationId, state: "paid" });
      await activate(reservationId, later);
      reportPaid(earlier);

      await sweep();

      expect(await deliverRecoveries()).toEqual(["refund_required"]);
      expect(await read({ reservationId, attemptId: earlier })).toMatchObject({
        reservation: "confirmed",
        payment: "paid",
        active: later,
        attempt: "paid",
        refund: "required",
      });
      expect(await read({ reservationId, attemptId: later })).toMatchObject({
        attempt: "paid",
        refund: "not_required",
      });
      expect(cancelReservation).not.toHaveBeenCalled();
    });

    test("a declined card gets one successful check after a day", async () => {
      const payment = await insertEndedCard({ reservation: "cancelled" });
      answers.set(`order-${payment.attemptId}`, "declined");
      const before = await read(payment);
      await sweep(-5);
      expect(lookups).toHaveLength(0);
      await sweep();
      await sweep(61);
      await sweep(60 * 24);
      expect(lookups).toHaveLength(1);
      expect(await read(payment)).toEqual(before);
      expect(queue.published()).toEqual([]);
    });

    test("an old attempt waits for fresh notification evidence and an unanswered notification ages out", async () => {
      const payment = await insertEndedCard({ reservation: "cancelled" });
      const order = `order-${payment.attemptId}`;
      answers.set(order, "unreachable");
      await sweep(7 * 24 * 60);
      expect(lookups).toHaveLength(0);
      await insertUnsettledNotification(
        payment.attemptId,
        "failed",
        -7 * 24 * 60
      );
      await sweep(7 * 24 * 60 + 3);
      // A single unsuccessful provider check makes transport retries.
      const calls = lookups.length;
      expect(calls).toBeGreaterThan(0);
      await sweep(14 * 24 * 60 + 3);
      expect(lookups).toHaveLength(calls);
    });

    test.each(["authorized", "wrong amount"] as const)(
      "rechecks a %s payment hourly, then recovers a capture without a notification",
      async (answer) => {
        const payment = await insertEndedCard({ reservation: "cancelled" });
        answers.set(`order-${payment.attemptId}`, answer);
        await sweep();
        await sweep(30);
        expect(lookups).toHaveLength(1);
        await sweep(61);
        expect(lookups).toHaveLength(2);
        reportPaid(payment.attemptId);
        await sweep(122);
        await deliverRecoveries();
        expect(await read(payment)).toMatchObject(refunded);
      }
    );

    test.each([
      ["authorized", "not_captured", "voided"],
      ["partly refunded", "partly_refunded", "refunded"],
      ["wrong amount", "mismatch", "wrong amount, refunded"],
      ["authorized", "not_captured", "declined"],
    ] as const)(
      "shows staff a payment the provider reports as %s (%s) until it reports it %s",
      async (answer, problem, settledAnswer) => {
        const { attemptId, reservationId } = await insertEndedCard({
          reservation: "cancelled",
          ...unpaidOutcomeColumns("bank_step_unfinished"),
        });
        const order = `order-${attemptId}`;
        const quiet = { queued: false, group: "cancelled", problems: [] };
        expect(await readStaffItem(reservationId)).toEqual(quiet);

        answers.set(order, answer);
        await sweep();
        const item = { queued: true, group: "attention", problems: [problem] };
        expect(await readStaffItem(reservationId)).toEqual(item);

        await pool.query(
          "update payment_attempts set created_at = now() - interval '30 days' where id = $1",
          [attemptId]
        );
        await sweep(61);
        expect(lookups).toHaveLength(2);
        expect(await readStaffItem(reservationId)).toEqual(item);
        answers.set(order, settledAnswer);
        await sweep(122);
        expect(await readStaffItem(reservationId)).toEqual(quiet);

        // Settled and out of the window, it is never asked about again.
        await sweep(60 * 24);
        expect(lookups).toHaveLength(3);
        // The reason its hold was released still refuses a retry in place.
        const { rows } = await pool.query(
          "select unpaid_outcome from payment_attempts where id = $1",
          [attemptId]
        );
        expect(rows).toEqual([{ unpaid_outcome: "bank_step_unfinished" }]);
      }
    );

    test("a fresh notification can reclaim a completed check after two minutes", async () => {
      const payment = await insertEndedCard({ reservation: "cancelled" });
      answers.set(`order-${payment.attemptId}`, "authorized");
      await sweep();
      await insertUnsettledNotification(payment.attemptId, "failed", -1);
      reportPaid(payment.attemptId);
      await sweep(2);
      expect(lookups).toHaveLength(1);
      await Promise.all([sweep(3), sweep(3)]);
      expect(lookups).toHaveLength(2);
      await deliverRecoveries();
      expect(await read(payment)).toMatchObject(refunded);
    });

    test("hands a held payment to its recovery once the provider reports it paid", async () => {
      const payment = await insertEndedCard({ reservation: "cancelled" });
      answers.set(`order-${payment.attemptId}`, "authorized");
      await sweep();

      reportPaid(payment.attemptId);
      await sweep(61);
      await deliverRecoveries();

      expect(await read(payment)).toMatchObject(refunded);
      expect(await readStaffItem(payment.reservationId)).toEqual({
        queued: true,
        group: "attention",
        problems: [],
      });
    });

    test("reports the held card of a booking its later payment confirmed", async () => {
      const { attemptId, reservationId } = await insertSharedWindow({
        reservation: "confirmed",
        paidByQr: true,
        cardState: "pending",
      });
      answers.set(`order-${attemptId}`, "authorized");

      await sweep();

      expect(await readStaffItem(reservationId)).toEqual({
        queued: true,
        group: "attention",
        problems: ["not_captured"],
      });
      expect(await read({ reservationId, attemptId })).toMatchObject({
        reservation: "confirmed",
        payment: "paid",
      });
    });

    test("a QR-displaced card holding money waits for an hourly sweep unless a notification fails", async () => {
      const { attemptId } = await insertSharedWindow({
        reservation: "confirmed",
        paidByQr: true,
        cardState: "pending",
      });
      answers.set(`order-${attemptId}`, "authorized");
      const need = () =>
        run(
          nextUnreportedPayments(Temporal.Now.instant()).pipe(
            Effect.provide(services())
          )
        );
      await sweep();
      expect((await need()).due).toBeNull();
      await sweep(59);
      expect(lookups).toHaveLength(1);
      await sweep(60);
      expect(lookups).toHaveLength(2);
      const before = Temporal.Now.instant().add({
        minutes: 63,
      }).epochMilliseconds;
      await insertUnsettledNotification(attemptId, "failed", -61);
      const due = (await need()).due;
      expect(due).toBeGreaterThanOrEqual(before);
      expect(due).toBeLessThan(before + 5000);
      await sweep(63);
      expect(lookups).toHaveLength(3);
      expect((await need()).due).toBeNull();
    });

    test("leaves a payment that is still open to its own checks", async () => {
      const reservationId = await insertBooking({ payment: "pending" });
      const attemptId = await insertAttempt({
        reservationId,
        state: "pending",
      });
      await activate(reservationId, attemptId);
      reportPaid(attemptId);

      await sweep();

      expect(lookups).toEqual([]);
    });
  });

  describe("when the provider doesn't answer our lookup", () => {
    /** An open card payment, alone or beside a QR payment. */
    const insertOpenCard = async (
      input: {
        readonly shared?: boolean;
        readonly holdMinutesLeft?: number;
      } = {}
    ) => {
      const holdMinutesLeft = input.holdMinutesLeft ?? 20;
      const reservationId = await insertBooking({
        payment: "pending",
        holdMinutesLeft,
      });
      const attemptId = await insertAttempt({
        reservationId,
        state: "pending",
      });
      if (input.shared) {
        const qrAttemptId = await insertAttempt({
          reservationId,
          provider: "fio",
          state: "pending",
        });
        await run(
          db.insert(reservationPaymentWindows).values({
            orderId: standaloneReservationOrderId(reservationId),
            accountKey: "synthetic-account",
            expiresAt: Temporal.Now.instant().add({ minutes: holdMinutesLeft }),
            cardAttemptId: attemptId,
            qrAttemptId,
          })
        );
        await activate(reservationId, qrAttemptId);
      } else {
        await activate(reservationId, attemptId);
      }
      return { reservationId, attemptId };
    };

    test.each([
      { shared: false, state: "failed" },
      { shared: false, state: "received" },
      { shared: true, state: "failed" },
    ] as const)(
      "confirms a paid booking without a second notification ($state, shared: $shared)",
      async ({ shared, state }) => {
        const payment = await insertOpenCard({ shared });
        await insertUnsettledNotification(payment.attemptId, state);
        reportPaid(payment.attemptId);

        await sweep();
        await sweep(6);

        expect(await read(payment)).toMatchObject(confirmed);
        expect(fulfilled).toEqual([payment.reservationId]);

        await sweep(75);
        expect(lookups).toHaveLength(1);
        expect(fulfilled).toHaveLength(1);
      }
    );

    test("asks again on the next run while the provider stays away", async () => {
      const payment = await insertOpenCard();
      await insertUnsettledNotification(payment.attemptId);
      answers.set(`order-${payment.attemptId}`, "unreachable");

      expect(await sweep()).toMatchObject({
        late: { unreportedPayments: { count: 0, failed: 1 } },
      });
      const asked = lookups.length;
      await sweep(5);
      expect(lookups.length).toBeGreaterThan(asked);
      expect(await read(payment)).toMatchObject({
        reservation: "held",
        payment: "pending",
        attempt: "pending",
      });

      reportPaid(payment.attemptId);
      await sweep(10);
      await sweep(16);
      expect(await read(payment)).toMatchObject(confirmed);
      expect(fulfilled).toEqual([payment.reservationId]);
    });

    test("asks again on the next run about a payment that ended unpaid", async () => {
      const payment = await insertEndedCard({ reservation: "cancelled" });
      answers.set(`order-${payment.attemptId}`, "unreachable");
      await sweep();
      reportPaid(payment.attemptId);

      await sweep(5);

      await deliverRecoveries();
      expect(await read(payment)).toMatchObject(refunded);
    });

    test("keeps a held payment with staff while the provider stays away", async () => {
      const { attemptId, reservationId } = await insertEndedCard({
        reservation: "cancelled",
      });
      const order = `order-${attemptId}`;
      answers.set(order, "authorized");
      await sweep();
      await pool.query(
        "update payment_attempts set created_at = now() - interval '30 days' where id = $1",
        [attemptId]
      );

      answers.set(order, "unreachable");
      await sweep(61);
      expect(await readStaffItem(reservationId)).toMatchObject({
        queued: true,
        problems: ["not_captured"],
      });

      const calls = lookups.length;
      expect(calls).toBeGreaterThan(1);
      answers.set(order, "voided");
      await sweep(66);
      expect(lookups).toHaveLength(calls);
      await sweep(122);
      expect(await readStaffItem(reservationId)).toMatchObject({
        queued: false,
        problems: [],
      });
    });

    test("settles a paid booking whose hold ran out without any notification", async () => {
      const payment = await insertOpenCard({ holdMinutesLeft: -11 });
      reportPaid(payment.attemptId);

      await sweep();
      await sweep(6);

      expect(await read(payment)).toMatchObject(confirmed);
      expect(fulfilled).toEqual([payment.reservationId]);
    });

    test("checks an unpaid open payment again only when a newer notification fails", async () => {
      const payment = await insertOpenCard();
      await insertUnsettledNotification(payment.attemptId);
      answers.set(`order-${payment.attemptId}`, "unfinished");
      await sweep();
      await sweep(5);
      expect(lookups).toHaveLength(1);

      await insertUnsettledNotification(payment.attemptId, "failed", -1);
      reportPaid(payment.attemptId);
      await sweep(5);

      expect(await read(payment)).toMatchObject({ payment: "paid" });
    });

    test("leaves an open payment to a notification still being handled", async () => {
      const payment = await insertOpenCard();
      await insertUnsettledNotification(payment.attemptId, "received", 0);
      reportPaid(payment.attemptId);

      await sweep();

      expect(lookups).toEqual([]);
    });

    test("settles an open payment once when runs overlap", async () => {
      const payment = await insertOpenCard();
      await insertUnsettledNotification(payment.attemptId);
      reportPaid(payment.attemptId);

      await Promise.all([sweep(), sweep(), sweep()]);
      await sweep(6);

      expect(lookups).toHaveLength(1);
      expect(fulfilled).toEqual([payment.reservationId]);
      expect(await read(payment)).toMatchObject(confirmed);
    });
  });

  // Every way the money can stand against every way the booking can have ended.
  describe("a card payment that ended unpaid", () => {
    const bookings = {
      "still held": () =>
        insertEndedCard({ state: "failed", holdMinutesLeft: 20 }),
      released: () => insertEndedCard({ reservation: "cancelled" }),
      "confirmed by another payment": () =>
        insertSharedWindow({ reservation: "confirmed", paidByQr: true }),
      "cancelled by staff": async () => {
        const payment = await insertEndedCard({ reservation: "cancelled" });
        await pool.query(
          "update workspace_reservations set cancellation_cause = 'operator' where id = $1",
          [payment.reservationId]
        );
        return payment;
      },
    } as const;
    type Booking = keyof typeof bookings;
    const everyBooking: readonly Booking[] = [
      "still held",
      "released",
      "confirmed by another payment",
      "cancelled by staff",
    ];

    const casesOf = <const Rest extends readonly unknown[]>(
      ...rows: readonly (readonly [NexiMoneyAnswer, ...Rest])[]
    ) =>
      rows.flatMap(([money, ...rest]) =>
        everyBooking.map((booking) => [money, booking, ...rest] as const)
      );

    test.each(
      casesOf(
        ["declined", null],
        ["cancelled by the customer", null],
        ["without operations", null],
        ["voided", null],
        ["refunded", null],
        ["refunded before settlement", null],
        ["wrong amount, refunded", null],
        ["authorized", "not_captured"],
        ["partly captured", "mismatch"],
        ["wrong amount", "mismatch"],
        ["of an unknown result", "not_captured"],
        ["of an unknown type", "not_captured"],
        ["refunded by an unknown amount", "partly_refunded"],
        ["partly refunded", "partly_refunded"]
      )
    )(
      "whose money is %s pays for nothing on a booking %s",
      async (money, booking, problem) => {
        const payment = await bookings[booking]();
        answers.set(`order-${payment.attemptId}`, money);
        const before = await read(payment);

        await sweep();

        expect(queue.published()).toEqual([]);
        expect(await deliverRecoveries()).toEqual([]);
        expect(await read(payment)).toEqual(before);
        expect(fulfilled).toEqual([]);
        const item = await readStaffItem(payment.reservationId);
        expect(item).toMatchObject({
          queued: problem !== null,
          problems: problem ? [problem] : [],
        });
      }
    );

    test.each(
      (["captured", "with a refund pending"] as const).flatMap((money) =>
        (
          [
            ["still held", "not_required", "confirmed"],
            ["released", "required", "cancelled"],
            ["confirmed by another payment", "required", "confirmed"],
            ["cancelled by staff", "required", "cancelled"],
          ] as const
        ).map((row) => [money, ...row] as const)
      )
    )(
      "whose money is %s ends as a booking or a refund: %s",
      async (money, booking, refund, reservation) => {
        const payment = await bookings[booking]();
        answers.set(`order-${payment.attemptId}`, money);

        await sweep();
        await deliverRecoveries();

        expect(await read(payment)).toMatchObject({
          reservation,
          attempt: "paid",
          refund,
        });
        expect(await readStaffItem(payment.reservationId)).toMatchObject({
          queued: refund === "required",
          problems: [],
        });
      }
    );
  });

  describe("when the money goes back while its recovery waits", () => {
    const waitingRecovery = async (
      booking: Parameters<typeof insertEndedCard>[0]
    ) => {
      const payment = await insertEndedCard(booking);
      reportPaid(payment.attemptId);
      await sweep();
      return payment;
    };
    const readRefund = async (attemptId: string) => {
      const { rows } = await pool.query(
        "select state, refund_state, refunded_amount_value, refund_target_value from payment_attempts where id = $1",
        [attemptId]
      );
      return rows[0];
    };
    const bookings = [
      ["still held", { state: "failed", holdMinutesLeft: 20 }],
      ["released", { reservation: "cancelled" }],
    ] as const;

    test.each(
      bookings.flatMap(([name, booking]) =>
        (["refunded", "refunded before settlement", "voided"] as const).map(
          (money) => [name, money, booking] as const
        )
      )
    )(
      "gives up a booking %s whose payment was %s and leaves staff nothing to do",
      async (_name, money, booking) => {
        const payment = await waitingRecovery(booking);
        answers.set(`order-${payment.attemptId}`, money);

        expect(await deliverRecoveries()).toEqual(["refund_required"]);

        expect(await read(payment)).toMatchObject({
          reservation: "cancelled",
          recovery: "refund_required",
        });
        expect(await readRefund(payment.attemptId)).toEqual({
          state: "paid",
          refund_state: "refunded",
          refunded_amount_value: 35_000,
          refund_target_value: null,
        });
        expect(fulfilled).toEqual([]);
        expect(await readStaffItem(payment.reservationId)).toEqual({
          queued: false,
          group: "cancelled",
          problems: [],
        });
      }
    );

    test.each(
      bookings.flatMap(([name, booking]) =>
        (["partly refunded", "refunded by an unknown amount"] as const).map(
          (money) => [name, money, booking] as const
        )
      )
    )(
      "gives up a booking %s that was %s and has staff return the rest",
      async (_name, money, booking) => {
        const payment = await waitingRecovery(booking);
        answers.set(`order-${payment.attemptId}`, money);

        expect(await deliverRecoveries()).toEqual(["refund_required"]);

        expect(await read(payment)).toMatchObject({ reservation: "cancelled" });
        expect(fulfilled).toEqual([]);
        const staffItem = { queued: true, group: "attention", problems: [] };
        expect(await readStaffItem(payment.reservationId)).toEqual(staffItem);

        const checkRefund = () =>
          run(
            Effect.gen(function* () {
              const attempts = yield* PaymentAttemptRepository;
              const refunds = yield* PaymentRefundService;
              const attempt = yield* attempts.findById(
                paymentAttemptIdSchema.make(payment.attemptId)
              );
              if (!attempt || !isProviderPaymentAttempt(attempt))
                return yield* Effect.die("Expected a card payment.");
              return yield* refunds.reconcileAttempt({
                attempt,
                correlationId: payment.reservationId,
              });
            }).pipe(Effect.provide(services()))
          );
        expect(await checkRefund()).toBe(
          money === "partly refunded" ? "below_target" : "no_refund"
        );
        expect(await readStaffItem(payment.reservationId)).toEqual(staffItem);

        answers.set(`order-${payment.attemptId}`, "refunded");
        expect(await checkRefund()).toBe("recorded");
        expect(await readStaffItem(payment.reservationId)).toMatchObject({
          queued: false,
        });
      }
    );
  });

  describe("when the queue is down as the payment arrives", () => {
    test("confirms a booking paid in time within minutes", async () => {
      const reservationId = await insertBooking({
        payment: "pending",
        holdMinutesLeft: 20,
      });
      const attemptId = await insertAttempt({
        reservationId,
        state: "pending",
      });
      await activate(reservationId, attemptId);
      await run(
        Effect.flatMap(PaymentLifecycleRepository, (lifecycle) =>
          lifecycle.markPaid({
            id: attemptId,
            orderId: standaloneReservationOrderId(reservationId),
            paidAt: Temporal.Now.instant(),
          })
        ).pipe(Effect.provide(services()))
      );

      await sweep(4);
      expect(fulfilled).toEqual([]);
      await sweep(6);
      await sweep(11);

      expect(fulfilled).toEqual([reservationId]);
      expect(await read({ reservationId, attemptId })).toMatchObject(confirmed);
    });

    test("settles a late payment once the queue is back", async () => {
      const payment = await insertEndedCard({
        state: "failed",
        holdMinutesLeft: 20,
      });
      reportPaid(payment.attemptId);
      queueAvailable = false;
      await sweep();
      expect(await read(payment)).toMatchObject({ recovery: "pending" });
      expect(await sweep(5)).toMatchObject({
        late: { stalledRecoveries: { count: 0, failed: 1 } },
      });

      queueAvailable = true;
      expect(await sweep(10)).toMatchObject({
        late: { stalledRecoveries: { count: 1, failed: 0 } },
      });
      expect(await deliverRecoveries()).toEqual(["recovered"]);
      expect(await read(payment)).toMatchObject(confirmed);
      expect(fulfilled).toEqual([payment.reservationId]);

      await sweep(75);
      expect(await deliverRecoveries()).toEqual([]);
    });
  });

  test("queues a recovery again after its own message ran out of retries", async () => {
    const payment = await insertEndedCard({ reservation: "cancelled" });
    reportPaid(payment.attemptId);
    await startRecovery(payment, 10);
    // The queue still remembers the spent message's name and drops a repeat.
    await run(
      Effect.flatMap(LatePaymentRecoveryQueueService, (service) =>
        service.enqueue({
          paymentAttemptId: paymentAttemptIdSchema.make(payment.attemptId),
        })
      ).pipe(Effect.provide(services()))
    );
    queue.dropPending();

    await sweep();

    expect(await deliverRecoveries()).toEqual(["refund_required"]);
    expect(await read(payment)).toMatchObject(refunded);
  });

  test("takes over a recovery whose run died, but not one still running", async () => {
    const payment = await insertEndedCard({ reservation: "cancelled" });
    reportPaid(payment.attemptId);
    await startRecovery(payment);
    const setClaimAge = (minutes: number) =>
      pool.query(
        "update late_payment_recoveries set state = 'processing', claimed_at = now() - make_interval(mins => $2) where payment_attempt_id = $1",
        [payment.attemptId, minutes]
      );
    await setClaimAge(3);
    await sweep();
    expect(await deliverRecoveries()).toEqual([]);

    await setClaimAge(7);
    await sweep();
    expect(await deliverRecoveries()).toEqual(["refund_required"]);
    expect(await read(payment)).toMatchObject(refunded);
  });

  test("refunds a card that lands while cleanup is releasing the booking, after waiting for that release", async () => {
    const payment = await insertEndedCard({
      reservation: "cancelling",
      ...unpaidOutcomeColumns("bank_step_unfinished"),
    });
    const setReleaseAge = (minutes: number) =>
      pool.query(
        "update workspace_reservations set updated_at = now() - make_interval(mins => $2) where id = $1",
        [payment.reservationId, minutes]
      );
    await setReleaseAge(1);
    reportPaid(payment.attemptId);

    await sweep();
    expect(await deliverRecoveries()).toEqual(["waits"]);
    expect(await read(payment)).toMatchObject({
      reservation: "cancelling",
      attempt: "expired",
      refund: "not_required",
    });
    expect(cancelReservation).not.toHaveBeenCalled();

    // The run that claimed the release died; ten minutes later it is stale.
    await setReleaseAge(11);
    await pool.query(
      "update late_payment_recoveries set claimed_at = now() - interval '11 minutes' where payment_attempt_id = $1",
      [payment.attemptId]
    );
    await sweep(60);
    expect(await deliverRecoveries()).toEqual(["refund_required"]);
    expect(await read(payment)).toMatchObject(refunded);
    expect(cancelReservation).toHaveBeenCalledTimes(1);
  });

  test("settles a payment once when runs and deliveries overlap", async () => {
    const payment = await insertEndedCard({
      state: "failed",
      holdMinutesLeft: 20,
    });
    reportPaid(payment.attemptId);

    await Promise.all([sweep(), sweep(), sweep()]);
    expect(lookups).toHaveLength(1);
    await startRecovery(payment, 10);
    await Promise.all([sweep(), sweep(65)]);
    await Promise.all([deliverRecoveries(), deliverRecoveries()]);
    await sweep(130);
    await deliverRecoveries();

    expect(await read(payment)).toMatchObject(confirmed);
    const { rows } = await pool.query(
      "select state, refund_state from payment_attempts"
    );
    expect(rows).toEqual([{ state: "paid", refund_state: "not_required" }]);
    expect(cancelReservation).not.toHaveBeenCalled();
  });
});
