import { expect, mock, test } from "bun:test";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { Data, type Duration, Effect, Fiber, Layer, Logger } from "effect";
import { TestClock } from "effect/testing";
import { WorkspaceDatabaseAdvisoryLock } from "../db/postgres-advisory-lock";
import { unusedWorkspaceDatabase } from "../db/recording-database.test-utils";
import { AccountingDocumentSnapshots } from "../features/accounting/accounting-document-snapshots";
import { CheckoutAnalytics } from "../features/checkout/backend/analytics/checkout-analytics.service";
import { PaymentSubmitDocuments } from "../features/checkout/backend/checkout/payment-submit-documents";
import {
  QueueMessageSendError,
  QueuePublisher,
} from "../shared/backend/queue/queue-publisher";
import { configured } from "../shared/preview-runtime.test-utils";

const orderId = orderIdSchema.make("00000000-0000-4000-8000-000000000001");

class DeliveryFailed extends Data.TaggedError("DeliveryFailed") {}

const steps: string[] = [];
let delivery: Effect.Effect<void, DeliveryFailed> = Effect.void;
const fulfillment = await import(
  "../features/passes/backend/pass-purchase-fulfillment"
);
mock.module("../features/passes/backend/pass-purchase-fulfillment", () => ({
  ...fulfillment,
  makePassPurchaseFulfillment: Effect.succeed((id: string) =>
    Effect.suspend(() => {
      steps.push(`delivered ${id}`);
      return delivery;
    })
  ),
}));
const { makeRequestPassPurchaseOrderPaymentHandler } = await import(
  "./pass-purchase-order-payment-handler"
);
const { startRequestFollowUp } = await import("../shared/request-follow-up");

/**
 * A request that saves a pass payment after a payment check of `checkedFor`,
 * run to its answer. Its caller gives up 25 seconds after it started.
 */
const fulfillInRequest = async ({
  checkedFor = "0 seconds",
  deliver = Effect.void,
  queue = "up",
}: {
  readonly checkedFor?: Duration.Input;
  readonly deliver?: typeof delivery;
  readonly queue?: "up" | "down" | "stuck";
} = {}) => {
  steps.length = 0;
  delivery = deliver;
  const started = Effect.gen(function* () {
    const request = yield* Effect.forkChild(
      Effect.gen(function* () {
        const withinRequest = yield* startRequestFollowUp;
        yield* Effect.sleep(checkedFor);
        const handler = yield* makeRequestPassPurchaseOrderPaymentHandler({
          onPaid: (id) => {
            steps.push(`told ${id}`);
          },
          withinRequest,
        });
        yield* handler.fulfill(orderId);
      })
    );
    yield* TestClock.adjust("24 seconds");
    const answer = request.pollUnsafe()?._tag ?? "no answer";
    yield* Fiber.interrupt(request);
    return answer;
  });
  return Effect.runPromise(
    started.pipe(
      Effect.provide(
        Layer.mergeAll(
          unusedWorkspaceDatabase,
          Layer.mock(WorkspaceDatabaseAdvisoryLock, {}),
          Layer.mock(CheckoutAnalytics, {}),
          Layer.mock(AccountingDocumentSnapshots, {}),
          Layer.mock(PaymentSubmitDocuments, {}),
          Layer.succeed(QueuePublisher, {
            publish: ({ topic, message }) =>
              Effect.suspend(() => {
                if (queue === "stuck") return Effect.never;
                if (queue === "down")
                  return Effect.fail(new QueueMessageSendError({ topic }));
                steps.push(`queued ${topic} ${JSON.stringify(message)}`);
                return Effect.succeed("published" as const);
              }),
          }),
          configured({ WORKSPACE_DEPLOYMENT_STAGE: "preview" }),
          Logger.layer([]),
          TestClock.layer()
        )
      )
    )
  );
};

const queued = `queued workspace-paid-fulfillment ${JSON.stringify({ orderId })}`;

test("a paid pass is queued before the request delivers it", async () => {
  expect(await fulfillInRequest()).toBe("Success");
  expect(steps).toEqual([`told ${orderId}`, queued, `delivered ${orderId}`]);
});

test.each(["down", "stuck"] as const)(
  "a queue that is %s leaves the delivery to this request",
  async (queue) => {
    expect(await fulfillInRequest({ queue })).toBe("Success");
    expect(steps).toEqual([`told ${orderId}`, `delivered ${orderId}`]);
  }
);

test("a stuck queue and a delivery that never ends still let the request answer", async () => {
  const never = { queue: "stuck", deliver: Effect.never } as const;
  expect(await fulfillInRequest(never)).toBe("Success");
});

test.each([
  ["fails", Effect.fail(new DeliveryFailed())],
  ["crashes", Effect.die("synthetic defect")],
  ["never ends", Effect.never],
] as const)(
  "a delivery that %s is left to its queued task, and the payment stays taken",
  async (_how, deliver) => {
    expect(await fulfillInRequest({ deliver })).toBe("Success");
    expect(steps).toContain(queued);
  }
);

test("a delivery behind a slow payment check still ends before the caller gives up", async () => {
  const slow = { checkedFor: "15 seconds", deliver: Effect.never } as const;
  expect(await fulfillInRequest(slow)).toBe("Success");
  expect(steps).toEqual([`told ${orderId}`, queued, `delivered ${orderId}`]);
});

test("a payment check that used up the request leaves the whole delivery to the queue", async () => {
  expect(await fulfillInRequest({ checkedFor: "21 seconds" })).toBe("Success");
  expect(steps).toEqual([`told ${orderId}`, queued]);
});
