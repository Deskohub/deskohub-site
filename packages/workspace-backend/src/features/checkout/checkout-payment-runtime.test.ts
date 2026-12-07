import { expect, test } from "bun:test";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import {
  reservationIdForOrder,
  type WorkspaceReservationId,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../../db/database.service";
import { collectQueuePublications } from "../../shared/backend/queue/collected-queue-publisher";
import {
  QueueMessageSendError,
  type QueuePublication,
  QueuePublisher,
} from "../../shared/backend/queue/queue-publisher";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { OrderPaymentHandlers } from "./backend/payment/order-payment-handlers.service";
import { LatePaymentRecoveryRepository } from "./backend/repositories/late-payment-recovery.repository";
import { PaymentLifecycleRepository } from "./backend/repositories/payment-lifecycle.repository";
import { orderHandlers, queueServices } from "./checkout-payment-runtime";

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
  fulfillReservation?: (
    orderId: WorkspaceReservationId
  ) => Effect.Effect<void, Error>
) =>
  Effect.flatMap(OrderPaymentHandlers, ({ byKind }) =>
    Effect.fromNullishOr(byKind.reservation)
  ).pipe(
    Effect.provide(
      orderHandlers(publisher, { fulfillReservation }).pipe(
        Layer.provide(queueServices(publisher)),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(WorkspaceDatabase, {
              get db(): never {
                throw new Error("Order handlers read the database");
              },
              transaction: () =>
                Effect.die(new Error("Order handlers used the database")),
            }),
            Layer.mock(WorkspaceReservationRepository)({}),
            Layer.mock(PaymentLifecycleRepository)({}),
            Layer.mock(LatePaymentRecoveryRepository)({})
          )
        )
      )
    )
  );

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

test("without an in-process run, fulfillment goes to the collected queue messages", async () => {
  const publications: QueuePublication[] = [];
  await Effect.runPromise(
    Effect.flatMap(
      reservationHandler(collectQueuePublications(publications)),
      (handler) => handler.fulfill(orderId)
    )
  );

  expect(publications).toEqual([
    {
      topic: "workspace-paid-fulfillment",
      message: { orderId },
      options: { idempotencyKey: `paid-fulfillment:${orderId}` },
    },
  ]);
});
