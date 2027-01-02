import { StandaloneHostFeatureFlagSources } from "@deskohub/workspace-backend/features/feature-flags/backend/standalone-feature-flag-sources";
import "@/shared/testing/workspace-test-env";

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { processMockPaymentWebhookRpc } from "@deskohub/workspace-backend/features/checkout/mock-payment-rpc";
import {
  QueueMessageSendError,
  QueuePublisher,
} from "@deskohub/workspace-backend/shared/backend/queue/queue-publisher";
import { eq, inArray } from "drizzle-orm";
import { ConfigProvider, Effect, Exit, Layer } from "effect";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import {
  latePaymentRecoveries,
  paymentAttempts,
  type WebhookEvent,
  webhookEvents,
  workspaceReservations,
} from "@/db/schema";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import { standaloneReservationOrderId } from "@/features/reservation/reservation-order-id.test-utils";
import { recordCapturedAnalytics } from "@/shared/testing/captured-analytics.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { connectWorkspacePostgresTestDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { FulfillmentLedger } from "../fulfillment/fulfillment-ledger.repository";
import { LatePaymentRecoveryRepository } from "../repositories/late-payment-recovery.repository";

const testDatabase = await connectWorkspacePostgresTestDatabase();
const amountMinor = 35_000;

type PaymentKind = "booking" | "late payment";

const topics = {
  booking: "workspace-paid-fulfillment",
  "late payment": "workspace-late-payment-recovery",
} as const satisfies Record<PaymentKind, string>;

describe.skipIf(!testDatabase)("Payment notification follow-up", () => {
  if (!testDatabase) return;
  const { db } = testDatabase;
  const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
  const reservationIds: WorkspaceReservationId[] = [];
  const paymentIds: string[] = [];

  // Like Cloud Tasks, the queue refuses a task name it already holds.
  const queued = new Map<string, string>();
  let queueAvailable = true;
  const queue = Layer.succeed(QueuePublisher, {
    publish: ({ topic, options }) =>
      Effect.suspend(() => {
        if (!queueAvailable)
          return Effect.fail(new QueueMessageSendError({ topic }));
        if (queued.has(options.idempotencyKey))
          return Effect.succeed("duplicate" as const);
        queued.set(options.idempotencyKey, topic);
        return Effect.succeed("published" as const);
      }),
  });

  const analytics = recordCapturedAnalytics();

  beforeEach(() => {
    analytics.clear();
    queued.clear();
    queueAvailable = true;
  });

  afterAll(async () => {
    analytics.restore();
    const attempts = await run(
      db
        .select({ id: paymentAttempts.id })
        .from(paymentAttempts)
        .where(inArray(paymentAttempts.workspaceReservationId, reservationIds))
    );
    const attemptIds = attempts.map(({ id }) => id);
    await run(
      db
        .delete(webhookEvents)
        .where(inArray(webhookEvents.paymentAttemptId, attemptIds))
    );
    await run(
      db
        .delete(latePaymentRecoveries)
        .where(inArray(latePaymentRecoveries.paymentAttemptId, attemptIds))
    );
    await testDatabase.pool.query(
      "delete from mock_payment_sessions where payment_id = any($1)",
      [paymentIds]
    );
    await run(
      db
        .update(workspaceReservations)
        .set({ activePaymentAttemptId: null })
        .where(inArray(workspaceReservations.id, reservationIds))
    );
    await run(
      db.delete(paymentAttempts).where(inArray(paymentAttempts.id, attemptIds))
    );
    await run(
      db
        .delete(workspaceReservations)
        .where(inArray(workspaceReservations.id, reservationIds))
    );
  });

  const capturedPayment = async (kind: PaymentKind) => {
    const paymentId = `mock-${crypto.randomUUID()}`;
    const token = randomBytes(32).toString("hex");
    const state = kind === "booking" ? "pending" : "expired";
    const reservation = await run(
      workspaceFixtures(db).reservation({
        stage: { reservation: "held", payment: state },
      })
    );
    reservationIds.push(reservation.id);
    paymentIds.push(paymentId);
    const attemptId = paymentAttemptIdSchema.make(crypto.randomUUID());
    await run(
      db.insert(paymentAttempts).values({
        id: attemptId,
        orderId: standaloneReservationOrderId(reservation.id),
        workspaceReservationId: reservation.id,
        provider: "mock",
        providerOrderId: paymentId,
        securityToken: token,
        state,
        failureCode: state === "expired" ? "fixture_expired" : null,
        amountValue: amountMinor,
        amountExponent: 2,
        currency: "CZK",
      })
    );
    await run(
      db
        .update(workspaceReservations)
        .set({ activePaymentAttemptId: attemptId })
        .where(eq(workspaceReservations.id, reservation.id))
    );
    await testDatabase.pool.query(
      `insert into mock_payment_sessions
        (payment_id, capability_hash, amount_minor, currency, return_url, outcome, decided_at)
       values ($1, $2, $3, 'CZK', 'https://checkout.example.test/return', 'approved', now())`,
      [paymentId, createHash("sha256").update(token).digest("hex"), amountMinor]
    );

    const eventId = crypto.randomUUID();
    /** The delivery's result, or why it was refused. */
    const notify = async (id = eventId) => {
      const exit = await Effect.runPromiseExit(
        processMockPaymentWebhookRpc({
          notification: { eventId: id, paymentId, token },
        }).pipe(
          Effect.provide(StandaloneHostFeatureFlagSources),
          Effect.provide(
            Layer.mergeAll(
              testDatabase.layer,
              WorkspaceDatabaseAdvisoryLock.makeLayer(
                testDatabase.databasePool
              ),
              queue
            )
          ),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({
              WORKSPACE_DEPLOYMENT_STAGE: "preview",
              WORKSPACE_PUBLIC_ORIGIN: "https://workspace-preview.vercel.app",
              RESERVATION_ACCESS_TOKEN_SECRET:
                "synthetic-preview-reservation-access-secret",
              ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_FOLLOW_UP:
                "synthetic accounting key for payment follow-up",
              // The settlement's analytics read the rest from here.
            }).pipe(ConfigProvider.orElse(ConfigProvider.fromEnv()))
          )
        )
      );
      if (Exit.isSuccess(exit)) {
        return exit.value.result.result.status;
      }
      const [reason] = exit.cause.reasons;
      assert(reason?._tag === "Fail", String(exit.cause));
      return "refused" as const;
    };
    const recordEvent = (state: WebhookEvent["state"]) =>
      run(
        db
          .update(webhookEvents)
          .set({
            state,
            processedAt: state === "processed" ? Temporal.Now.instant() : null,
            errorCode: state === "failed" ? "fixture_failure" : null,
          })
          .where(eq(webhookEvents.eventId, eventId))
      );
    const read = async () => {
      const [stored] = await run(
        db
          .select({
            reservation: workspaceReservations.reservationState,
            payment: workspaceReservations.paymentState,
            paidAt: workspaceReservations.paidAt,
            attempt: paymentAttempts.state,
            refund: paymentAttempts.refundState,
            recovery: latePaymentRecoveries.state,
          })
          .from(workspaceReservations)
          .innerJoin(
            paymentAttempts,
            eq(paymentAttempts.workspaceReservationId, workspaceReservations.id)
          )
          .leftJoin(
            latePaymentRecoveries,
            eq(latePaymentRecoveries.paymentAttemptId, paymentAttempts.id)
          )
          .where(eq(workspaceReservations.id, reservation.id))
      );
      assert(stored);
      return stored;
    };
    return {
      reservationId: reservation.id,
      attemptId,
      notify,
      recordEvent,
      read,
      /** A late payment is recovered later, so its notification completes none. */
      expectCompletionSentOnce: () =>
        expect(
          analytics.captured
            .filter(({ event }) => event === "payment completed")
            .map(({ properties }) => properties.payment_attempt_id)
        ).toEqual(kind === "booking" ? [attemptId] : []),
      expectOneMessage: () =>
        expect([...queued.values()]).toEqual([topics[kind]]),
    };
  };

  const kinds = ["booking", "late payment"] as const;

  test.each(kinds)(
    "queues a %s follow-up when the notification repeats after a queue outage",
    async (kind) => {
      const payment = await capturedPayment(kind);
      queueAvailable = false;
      expect(await payment.notify()).toBe("refused");
      const saved = await payment.read();
      expect(saved).toMatchObject(
        kind === "booking"
          ? { payment: "paid", attempt: "paid", recovery: null }
          : { payment: "expired", attempt: "expired", recovery: "pending" }
      );
      expect(await payment.notify()).toBe("refused");

      queueAvailable = true;
      expect(await payment.notify()).toBe("accepted");
      payment.expectCompletionSentOnce();
      payment.expectOneMessage();
      expect(await payment.read()).toEqual(saved);
    }
  );

  // Before this order of steps, an event was recorded as processed first and
  // its message sent afterwards.
  test.each(kinds)(
    "queues a %s follow-up that an earlier release recorded as processed",
    async (kind) => {
      const payment = await capturedPayment(kind);
      queueAvailable = false;
      await payment.notify();
      await payment.recordEvent("processed");
      const saved = await payment.read();

      expect(await payment.notify()).toBe("refused");
      queueAvailable = true;
      expect(await payment.notify()).toBe("duplicate");
      payment.expectCompletionSentOnce();
      payment.expectOneMessage();
      expect(await payment.read()).toEqual(saved);
    }
  );

  // An earlier release receiving a notification this one refused.
  test.each(kinds)(
    "finishes a %s notification left failed after its payment was saved",
    async (kind) => {
      const payment = await capturedPayment(kind);
      await payment.notify();
      queued.clear();
      await payment.recordEvent("failed");
      const saved = await payment.read();

      expect(await payment.notify()).toBe("accepted");
      payment.expectOneMessage();
      expect(await payment.read()).toEqual(saved);
    }
  );

  test.each(kinds)(
    "settles a %s once when repeated and different notifications arrive together",
    async (kind) => {
      const payment = await capturedPayment(kind);
      const later = crypto.randomUUID();
      const results = await Promise.all([
        payment.notify(),
        payment.notify(later),
        payment.notify(),
        payment.notify(later),
      ]);
      for (const status of results)
        expect(["accepted", "duplicate"]).toContain(status);
      payment.expectCompletionSentOnce();
      payment.expectOneMessage();
      expect(await payment.read()).toMatchObject({ refund: "not_required" });
    }
  );

  test("fulfills a booking once and queues nothing after that", async () => {
    const payment = await capturedPayment("booking");
    await payment.notify();
    // The queue forgets a finished task's name, so the claim must hold alone.
    queued.clear();
    await payment.notify();
    payment.expectOneMessage();
    const now = Temporal.Now.instant();
    const claims = await run(
      Effect.flatMap(FulfillmentLedger, (ledger) =>
        Effect.all(
          Array.from({ length: 4 }, () =>
            ledger.claimPaidFulfillment({
              id: payment.reservationId,
              staleProcessingBefore: now.subtract({ minutes: 10 }),
            })
          ),
          { concurrency: "unbounded" }
        )
      ).pipe(
        Effect.provide(
          FulfillmentLedger.Default.pipe(Layer.provide(testDatabase.layer))
        )
      )
    );
    expect(claims.filter((claim) => claim !== null)).toHaveLength(1);

    queued.clear();
    expect(await payment.notify()).toBe("duplicate");
    expect([...queued]).toEqual([]);
  });

  test("leaves a refunded late payment alone when its notification repeats", async () => {
    const payment = await capturedPayment("late payment");
    await payment.notify();
    const now = Temporal.Now.instant();
    await run(
      Effect.gen(function* () {
        const recoveries = yield* LatePaymentRecoveryRepository;
        const claimed = yield* Effect.all(
          [1, 2].map(() =>
            recoveries.claim({
              paymentAttemptId: payment.attemptId,
              staleProcessingBefore: now.subtract({ minutes: 10 }),
            })
          ),
          { concurrency: "unbounded" }
        );
        expect(claimed.filter((claim) => claim !== null)).toHaveLength(1);
        yield* recoveries.requireRefund({
          paymentAttemptId: payment.attemptId,
          workspaceReservationId: payment.reservationId,
          failureCode: "late_payment_spot_unavailable",
          completedAt: now,
        });
      }).pipe(
        Effect.provide(
          LatePaymentRecoveryRepository.Default.pipe(
            Layer.provide(testDatabase.layer)
          )
        )
      )
    );
    const refunded = await payment.read();
    expect(refunded).toMatchObject({
      refund: "required",
      recovery: "refund_required",
    });

    queued.clear();
    expect(await payment.notify()).toBe("duplicate");
    expect([...queued]).toEqual([]);
    expect(await payment.read()).toEqual(refunded);
  });
});
