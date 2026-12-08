import { expect, test } from "bun:test";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Effect, Exit, Layer } from "effect";
import { collectQueuePublications } from "../../shared/backend/queue/collected-queue-publisher";
import {
  QueueMessageSendError,
  type QueuePublication,
  QueuePublisher,
} from "../../shared/backend/queue/queue-publisher";
import { enqueueCollectedHoldCleanup } from "./prepare-pay-state-runtime";

const orderId = workspaceReservationIdSchema.make(
  "4b0f7c52-0f39-4a45-a1d4-5b0c3a7e9d21"
);
const schedule = {
  orderId,
  reservationHoldExpiresAt: Temporal.Now.instant().add({ minutes: 15 }),
};

test("enqueues each collected hold cleanup to the caller's queue publisher", async () => {
  const published: QueuePublication[] = [];
  await Effect.runPromise(
    enqueueCollectedHoldCleanup([schedule]).pipe(
      Effect.provide(collectQueuePublications(published))
    )
  );
  expect(published).toHaveLength(1);
  expect(published[0]?.topic).toBe("workspace-reservation-hold-cleanup");
  expect(published[0]?.message).toMatchObject({ orderId });
});

test("logs a hold cleanup that cannot be enqueued instead of failing the call", async () => {
  const exit = await Effect.runPromiseExit(
    enqueueCollectedHoldCleanup([schedule]).pipe(
      Effect.provide(
        Layer.succeed(QueuePublisher, {
          publish: ({ topic }) =>
            Effect.fail(new QueueMessageSendError({ topic })),
        })
      )
    )
  );
  expect(Exit.isSuccess(exit)).toBe(true);
});
