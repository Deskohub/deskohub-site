import { expect, test } from "bun:test";
import { decodeStandardSchema } from "@deskohub/standard-schema";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { withdrawalIdSchema } from "@deskohub/workspace-domain/features/withdrawal/withdrawal-identifiers";
import { Effect, Schema } from "effect";
import { defineQueueTopic } from "../../../../shared/backend/queue/queue-topic";
import { WithdrawalUnavailableError } from "../../../withdrawal/backend/withdrawal-recording";
import { paidFulfillmentRedelivery } from "./paid-fulfillment-queue-consumer";
import {
  matchPaidFulfillmentMessage,
  type PaidFulfillmentMessage,
  paidFulfillmentTopic,
} from "./paid-fulfillment-queue-publication";

const orderId = workspaceReservationIdSchema.make(
  "00000000-0000-4000-8000-000000000001"
);
const withdrawal = {
  id: withdrawalIdSchema.make("0c6f7c38-55bb-4a6e-9d2e-0b8f3b5e7a11"),
  // As exact as the ledger stores it.
  claimedAt: Temporal.Instant.from("2027-01-10T08:00:00.123456Z"),
};

/** A published message, as the worker receives it. */
const payload = (input: Parameters<typeof paidFulfillmentTopic.publish>[0]) =>
  JSON.parse(JSON.stringify(paidFulfillmentTopic.publication(input).message));

const consume = async (delivered: ReturnType<typeof payload>) => {
  const ran: PaidFulfillmentMessage[] = [];
  const run = (message: PaidFulfillmentMessage) =>
    Effect.sync(() => ran.push(message));
  const outcome = await Effect.runPromise(
    paidFulfillmentTopic.consume(
      matchPaidFulfillmentMessage({
        PaidOrder: run,
        RecordedWithdrawal: run,
      })
    )(
      {
        payload: delivered,
        topic: paidFulfillmentTopic.topic,
        messageId: "synthetic-task",
        deliveryCount: 1,
      },
      "durable"
    )
  );
  return { ran, outcome: outcome._tag };
};

test("a paid order's message keeps the form that tasks already queued have", async () => {
  expect(payload({ orderId })).toEqual({ orderId });
  expect(await consume({ orderId })).toEqual({
    ran: [{ _tag: "PaidOrder", orderId }],
    outcome: "Handled",
  });
});

test("a withdrawal's message names its exact claim", async () => {
  expect(await consume(payload({ withdrawal }))).toEqual({
    ran: [{ _tag: "RecordedWithdrawal", withdrawal }],
    outcome: "Handled",
  });
});

test("a worker from before withdrawals were queued drops their message", async () => {
  const older = defineQueueTopic({
    topic: "workspace-paid-fulfillment",
    label: "Paid fulfillment",
    message: Schema.toStandardSchemaV1(
      Schema.Struct({ orderId: workspaceReservationIdSchema })
    ),
    publish: (message: { readonly orderId: typeof orderId }) => ({
      message,
      key: message.orderId,
    }),
  });
  const ran: unknown[] = [];
  const outcome = await Effect.runPromise(
    older.consume((message) => Effect.sync(() => ran.push(message)))(
      {
        payload: payload({ withdrawal }),
        topic: older.topic,
        messageId: "synthetic-task",
        deliveryCount: 1,
      },
      "durable"
    )
  );
  expect({ ran, outcome: outcome._tag }).toEqual({
    ran: [],
    outcome: "Invalid",
  });
});

test("a message that is neither is refused", () => {
  for (const message of [
    {},
    { orderId: "" },
    { withdrawal: { id: withdrawal.id } },
    { withdrawal: { id: "not-a-withdrawal", claimedAt: "2027-01-10T08:00Z" } },
    { withdrawal: { id: withdrawal.id, claimedAt: "yesterday" } },
  ]) {
    expect(
      decodeStandardSchema(paidFulfillmentTopic.message, message)
    ).toBeUndefined();
  }
});

// Cloud Tasks refuses a key for up to a day, also after its task has run.
test("only a new claim queues a withdrawal again", () => {
  const key = (claimedAt: Temporal.Instant) =>
    paidFulfillmentTopic.publication({
      withdrawal: { ...withdrawal, claimedAt },
    }).options.idempotencyKey;
  const first = key(withdrawal.claimedAt);
  expect(key(Temporal.Instant.from("2027-01-10T08:00:00.123456Z"))).toBe(first);
  expect(key(withdrawal.claimedAt.add({ microseconds: 1 }))).not.toBe(first);
});

test("a withdrawal whose claim could not be read is delivered again later", () => {
  expect(
    paidFulfillmentRedelivery(
      new WithdrawalUnavailableError({ message: "Synthetic.", cause: null })
    )
  ).toMatchObject({ _tag: "WithBackoff" });
});
