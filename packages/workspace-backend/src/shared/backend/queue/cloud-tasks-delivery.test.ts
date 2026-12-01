import { expect, test } from "bun:test";
import { Effect } from "effect";
import { deliverCloudTask } from "./cloud-tasks-delivery";
import type {
  QueueDelivery,
  QueueDeliveryMode,
  QueueDeliveryOutcome,
} from "./queue-consumer";

const handled: QueueDeliveryOutcome = { _tag: "Handled" };

const taskRequest = (body: string) =>
  new Request("http://localhost/task", {
    method: "POST",
    headers: {
      "x-cloudtasks-taskname": "task-7",
      "x-cloudtasks-taskretrycount": "2",
    },
    body,
  });

const deliver = (body: string, outcome: QueueDeliveryOutcome = handled) => {
  const seen: Array<{ delivery: QueueDelivery; mode: QueueDeliveryMode }> = [];
  return Effect.runPromise(
    deliverCloudTask(
      taskRequest(body),
      "workspace-fio-account-poll",
      (delivery, mode) =>
        Effect.sync(() => {
          seen.push({ delivery, mode });
          return outcome;
        }),
      "preview"
    )
  ).then(async (response) => ({
    status: response.status,
    body: await response.json(),
    seen,
  }));
};

test("runs the consumer with the task body and its Cloud Tasks metadata", async () => {
  const result = await deliver(JSON.stringify({ account: "a" }));
  expect(result.status).toBe(200);
  expect(result.body).toEqual({ status: "handled" });
  expect(result.seen).toEqual([
    {
      delivery: {
        topic: "workspace-fio-account-poll",
        messageId: "task-7",
        deliveryCount: 3,
        payload: { account: "a" },
      },
      mode: "preview",
    },
  ]);
});

test("acknowledges a body that is not JSON without running the consumer", async () => {
  const result = await deliver("not json");
  expect(result.status).toBe(200);
  expect(result.body).toEqual({ status: "invalid" });
  expect(result.seen).toEqual([]);
});

test("answers a retryable failure with a server error", async () => {
  const result = await deliver("{}", {
    _tag: "Failed",
    reason: "unclassified",
    action: { _tag: "RetryDefault" },
  });
  expect(result.status).toBe(500);
});

test("retries when the wrapped operation fails", async () => {
  const response = await Effect.runPromise(
    deliverCloudTask(
      taskRequest("{}"),
      "workspace-fio-account-poll",
      () => Effect.succeed(handled),
      "durable",
      () => Effect.fail("publish failed")
    )
  );
  expect(response.status).toBe(500);
});
