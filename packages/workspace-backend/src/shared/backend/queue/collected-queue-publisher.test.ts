import { expect, test } from "bun:test";
import { Effect, Exit, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import {
  collectQueuePublications,
  publishPaymentPublications,
  publishRequestPublications,
  requestPublishBudget,
  retryingQueuePublisher,
} from "./collected-queue-publisher";
import {
  QueueMessageSendError,
  type QueuePublication,
  QueuePublisher,
} from "./queue-publisher";

const publication = (orderId: string): QueuePublication => ({
  topic: "workspace-paid-fulfillment",
  message: { orderId },
  options: { idempotencyKey: `paid-fulfillment:${orderId}` },
});

/** A message that no scheduled job makes up for. */
const notSwept = (orderId: string): QueuePublication => ({
  ...publication(orderId),
  topic: "workspace-fio-poll",
});

test("publishes each collected message under its own idempotency key", async () => {
  const collected: QueuePublication[] = [];
  const published: QueuePublication[] = [];
  await Effect.runPromise(
    Effect.gen(function* () {
      const publisher = yield* QueuePublisher;
      yield* publisher.publish(publication("order-1"));
      yield* publisher.publish(publication("order-2"));
    }).pipe(
      Effect.provide(collectQueuePublications(collected)),
      Effect.andThen(publishPaymentPublications(collected)),
      Effect.provide(collectQueuePublications(published))
    )
  );
  expect(published).toEqual([publication("order-1"), publication("order-2")]);
});

test("fails the caller once a message still cannot be published after retries", async () => {
  let attempts = 0;
  const exit = await Effect.runPromiseExit(
    publishPaymentPublications([notSwept("order-1")]).pipe(
      Effect.provide(
        Layer.succeed(QueuePublisher, {
          publish: ({ topic }) =>
            Effect.suspend(() => {
              attempts += 1;
              return Effect.fail(new QueueMessageSendError({ topic }));
            }),
        })
      )
    )
  );
  expect(Exit.isFailure(exit)).toBe(true);
  expect(attempts).toBe(4);
});

test("sends a message at once and tries again while the queue refuses it", async () => {
  const published: QueuePublication[] = [];
  let attempts = 0;
  await Effect.runPromise(
    Effect.gen(function* () {
      const publisher = yield* QueuePublisher;
      yield* publisher.publish(publication("order-1"));
      expect(published).toEqual([publication("order-1")]);
    }).pipe(
      Effect.provide(
        retryingQueuePublisher({
          publish: (message) =>
            Effect.suspend(() => {
              attempts += 1;
              if (attempts < 3)
                return Effect.fail(
                  new QueueMessageSendError({ topic: message.topic })
                );
              published.push(message);
              return Effect.succeed("published" as const);
            }),
        })
      )
    )
  );
  expect(attempts).toBe(3);
});

test("stops waiting for a queue that never answers", async () => {
  const outcomes = await Effect.runPromise(
    Effect.gen(function* () {
      const paid = yield* Effect.forkChild(
        Effect.exit(publishPaymentPublications([publication("order-1")]))
      );
      const other = yield* Effect.forkChild(
        Effect.exit(publishPaymentPublications([notSwept("order-2")]))
      );
      yield* TestClock.adjust(requestPublishBudget);
      return {
        paid: yield* Fiber.join(paid),
        other: yield* Fiber.join(other),
      };
    }).pipe(
      Effect.provide(
        Layer.merge(
          Layer.succeed(QueuePublisher, { publish: () => Effect.never }),
          TestClock.layer()
        )
      )
    )
  );
  // A scheduled job makes up for the paid order's message.
  expect(Exit.isSuccess(outcomes.paid)).toBe(true);
  expect(Exit.isFailure(outcomes.other)).toBe(true);
});

test("a request fails on a lost message only when nothing makes up for it and no payment was taken", async () => {
  const lost = notSwept("order-3");
  const outcomes = await Effect.runPromise(
    Effect.all(
      [
        publishRequestPublications([publication("order-3")], {
          recorded: false,
        }),
        publishRequestPublications([lost], { recorded: false }),
        publishRequestPublications([lost], { recorded: true }),
      ].map(Effect.exit)
    ).pipe(
      Effect.provide(
        Layer.succeed(QueuePublisher, {
          publish: ({ topic }) =>
            Effect.fail(new QueueMessageSendError({ topic })),
        })
      )
    )
  );
  expect(outcomes.map(Exit.isSuccess)).toEqual([true, false, true]);
});
