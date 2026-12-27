import { expect, test } from "bun:test";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import {
  reservationIdForOrder,
  type WorkspaceReservationId,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Effect, Layer } from "effect";
import { unusedWorkspaceDatabase } from "../../db/recording-database.test-utils";
import { collectQueuePublications } from "../../shared/backend/queue/collected-queue-publisher";
import {
  QueueMessageSendError,
  type QueuePublication,
  QueuePublisher,
} from "../../shared/backend/queue/queue-publisher";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { CheckoutAnalytics } from "./backend/analytics/checkout-analytics.service";
import { OrderPaymentHandlers } from "./backend/payment/order-payment-handlers.service";
import { LatePaymentRecoveryRepository } from "./backend/repositories/late-payment-recovery.repository";
import { PaymentLifecycleRepository } from "./backend/repositories/payment-lifecycle.repository";
import {
  paymentFinalizationRuntime,
  type ReservationFulfillmentRun,
} from "./checkout-payment-runtime";

const orderId = orderIdSchema.make("01a24fb1-f37f-75c0-a1e4-8189ed2a94ca");
const reservationId = reservationIdForOrder(orderId);

/** A publisher whose every publish Cloud Tasks rejects. */
const rejectingPublisher = (attempts: QueuePublication[]) =>
  Layer.succeed(QueuePublisher, {
    publish: (publication) =>
      Effect.suspend(() => {
        attempts.push(publication);
        return Effect.fail(
          new QueueMessageSendError({ topic: publication.topic })
        );
      }),
  });

const reservationHandler = (
  publisher: Layer.Layer<QueuePublisher>,
  fulfillReservation: "queued" | ReservationFulfillmentRun
) =>
  Effect.gen(function* () {
    const payments = yield* paymentFinalizationRuntime({
      provider: "nexi",
      publisher,
      analytics: Layer.mock(CheckoutAnalytics)({}),
      fulfillReservation,
    });
    const { byKind } = yield* OrderPaymentHandlers.pipe(
      Effect.provide(
        payments.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              unusedWorkspaceDatabase,
              Layer.mock(WorkspaceReservationRepository)({}),
              Layer.mock(PaymentLifecycleRepository)({}),
              Layer.mock(LatePaymentRecoveryRepository)({})
            )
          )
        )
      )
    );
    return yield* Effect.fromNullishOr(byKind.reservation);
  }).pipe(Effect.provide(unusedWorkspaceDatabase));

test("an in-process fulfillment run takes over when Cloud Tasks rejects the paid-fulfillment enqueue", async () => {
  const attempts: QueuePublication[] = [];
  const fulfilled: WorkspaceReservationId[] = [];
  await Effect.runPromise(
    Effect.flatMap(
      reservationHandler(rejectingPublisher(attempts), (id) =>
        Effect.sync(() => {
          fulfilled.push(id);
        })
      ),
      (handler) => handler.scheduleFulfillment({ orderId })
    )
  );

  expect(attempts.map((attempt) => attempt.topic)).toEqual([
    "workspace-paid-fulfillment",
  ]);
  expect(fulfilled).toEqual([reservationId]);
});

test("an in-process fulfillment run fulfills a zero-total payment without the queue", async () => {
  const attempts: QueuePublication[] = [];
  const fulfilled: WorkspaceReservationId[] = [];
  await Effect.runPromise(
    Effect.flatMap(
      reservationHandler(rejectingPublisher(attempts), (id) =>
        Effect.sync(() => {
          fulfilled.push(id);
        })
      ),
      (handler) => handler.fulfill(orderId)
    )
  );

  expect(attempts).toEqual([]);
  expect(fulfilled).toEqual([reservationId]);
});

test("a queued channel sends fulfillment to the collected queue messages", async () => {
  const publications: QueuePublication[] = [];
  await Effect.runPromise(
    Effect.flatMap(
      reservationHandler(collectQueuePublications(publications), "queued"),
      (handler) => handler.fulfill(orderId)
    )
  );

  expect(publications).toEqual([
    {
      topic: "workspace-paid-fulfillment",
      message: { orderId },
      options: {
        idempotencyKey: `paid-fulfillment:${orderId}`,
        retentionSeconds: 24 * 60 * 60,
      },
    },
  ]);
});
