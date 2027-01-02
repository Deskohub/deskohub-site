import { expect, test } from "bun:test";
import { Effect } from "effect";
import { fioPollTopic } from "../../../features/checkout/backend/fio/fio-poll-queue";
import { campaignSendTopic } from "../../../features/email-campaigns/backend/campaign-send-queue.service";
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

test.each([
  [
    "windowDays",
    fioPollTopic.topic,
    fioPollTopic.consume(() => Effect.die("handled")),
    `{"accountKey":"${"a".repeat(64)}","deliveryId":"${crypto.randomUUID()}","windowDays":1e400}`,
  ],
  [
    "deliveryAttempt",
    campaignSendTopic.topic,
    campaignSendTopic.consume(() => Effect.die("handled")),
    `{"sendId":"${crypto.randomUUID()}","deliveryAttempt":1e400}`,
  ],
])(
  "acknowledges a message whose %s is too large to be finite without handling it",
  async (_field, topic, consume, body) => {
    const response = await Effect.runPromise(
      deliverCloudTask(taskRequest(body), topic, consume, "durable")
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "invalid" });
  }
);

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
