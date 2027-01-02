import { expect, mock, test } from "bun:test";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { Effect, Fiber, Layer, Logger } from "effect";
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

const steps: string[] = [];
let delivery: Effect.Effect<void, Error> = Effect.void;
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

/** A request that has just saved a pass payment, run to its answer. */
const fulfillInRequest = async ({
  deliver = Effect.void,
  queue = "up",
}: {
  readonly deliver?: typeof delivery;
  readonly queue?: "up" | "down" | "stuck";
} = {}) => {
  steps.length = 0;
  delivery = deliver;
  const started = Effect.gen(function* () {
    const handler = yield* makeRequestPassPurchaseOrderPaymentHandler((id) => {
      steps.push(`told ${id}`);
    });
    const request = yield* Effect.forkChild(handler.fulfill(orderId));
    // The website gives up after 25 seconds.
    yield* TestClock.adjust("20 seconds");
    return yield* Fiber.join(request);
  });
  const exit = await Effect.runPromiseExit(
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
  return exit._tag;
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
  ["fails", Effect.fail(new Error("dotypos unavailable"))],
  ["crashes", Effect.die("synthetic defect")],
  ["never ends", Effect.never],
] as const)(
  "a delivery that %s is left to its queued task, and the payment stays taken",
  async (_how, deliver) => {
    expect(await fulfillInRequest({ deliver })).toBe("Success");
    expect(steps).toContain(queued);
  }
);
