import { expect, test } from "bun:test";
import { Effect, Exit, Layer } from "effect";
import {
  collectQueuePublications,
  publishQueuePublications,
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
      Effect.andThen(publishQueuePublications(collected)),
      Effect.provide(collectQueuePublications(published))
    )
  );
  expect(published).toEqual([publication("order-1"), publication("order-2")]);
});

test("fails the caller once a message still cannot be published after retries", async () => {
  let attempts = 0;
  const exit = await Effect.runPromiseExit(
    publishQueuePublications([publication("order-1")]).pipe(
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
