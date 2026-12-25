import { expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { reservationIdForOrder } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { ConfigProvider, Effect, Exit, Fiber } from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { paidFulfillmentTopic } from "./backend/fulfillment/paid-fulfillment-queue-publication";
import {
  boundRequestFulfillment,
  containerPaymentChannel,
  RequestFulfillmentError,
} from "./container-payment-channel";

const orderId = reservationIdForOrder(
  orderIdSchema.make("01a24fb1-f37f-75c0-a1e4-8189ed2a94ca")
);

type CloudTasksAnswer = 200 | 503 | "hangs";

/** Publishes one message to a Cloud Tasks that gives `answers` in turn. */
const publishTo = (answers: readonly CloudTasksAnswer[]) => {
  const given: CloudTasksAnswer[] = [];
  const fetch = Object.assign(
    async (url: RequestInfo | URL) => {
      if (new URL(String(url)).hostname === "metadata.google.internal") {
        return Response.json({ access_token: "test-token", expires_in: 3600 });
      }
      const answer = answers[given.length] ?? 200;
      given.push(answer);
      return answer === "hangs"
        ? new Promise<Response>(() => undefined)
        : Response.json({}, { status: answer });
    },
    { preconnect: globalThis.fetch.preconnect }
  );
  const publishing = paidFulfillmentTopic.publish({ orderId }).pipe(
    Effect.provide(containerPaymentChannel.publisher),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          WORKSPACE_TASKS_PROJECT_ID: "test-project",
          WORKSPACE_TASKS_LOCATION: "europe-west1",
          WORKSPACE_TASKS_AUDIENCE: "https://worker.example.test",
          WORKSPACE_TASKS_INVOKER_EMAIL: testEmailAddress("invoker"),
          WORKSPACE_DEPLOYMENT_STAGE: "production",
        })
      )
    )
  );
  return { given, publishing };
};

test("a follow-up message Cloud Tasks refuses once is sent again", async () => {
  const { given, publishing } = publishTo([503]);
  await Effect.runPromise(publishing);
  expect(given).toEqual([503, 200]);
});

test("a Cloud Tasks that hangs holds a payment for ten seconds, retries included", async () => {
  const { given, publishing } = publishTo(["hangs", "hangs", "hangs", "hangs"]);
  const waiting = await Effect.runPromise(
    Effect.gen(function* () {
      const publish = yield* Effect.forkChild(Effect.exit(publishing));
      // The stubbed fetch answers outside the test clock.
      while (given.length === 0) yield* Effect.promise(() => Bun.sleep(1));
      yield* TestClock.adjust("9 seconds");
      const early = publish.pollUnsafe();
      yield* TestClock.adjust("1 second");
      return { early, exit: yield* Fiber.join(publish) };
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  );
  expect(waiting.early).toBeUndefined();
  expect(Exit.isFailure(waiting.exit)).toBe(true);
});

const failureOf = async (exit: Promise<Exit.Exit<void, Error>>) => {
  const settled = await exit;
  expect(Exit.isFailure(settled)).toBe(true);
  return Exit.isFailure(settled) ? Exit.findErrorOption(settled) : undefined;
};

test("a request fulfillment that outlasts its budget fails instead of holding the request", async () => {
  const failure = await failureOf(
    Effect.runPromiseExit(
      boundRequestFulfillment(() => Effect.never, "10 millis")(orderId)
    )
  );

  expect(failure?._tag).toBe("Some");
  expect(failure?._tag === "Some" && failure.value).toBeInstanceOf(
    RequestFulfillmentError
  );
});

test("a request fulfillment whose services die fails as a typed error", async () => {
  const failure = await failureOf(
    Effect.runPromiseExit(
      boundRequestFulfillment(() =>
        Effect.die(new Error("Fulfillment config could not load"))
      )(orderId)
    )
  );

  expect(failure?._tag === "Some" && failure.value).toBeInstanceOf(
    RequestFulfillmentError
  );
});

test("a request fulfillment that succeeds within its budget succeeds", async () => {
  const fulfilled: string[] = [];
  await Effect.runPromise(
    boundRequestFulfillment((id) =>
      Effect.sync(() => {
        fulfilled.push(id);
      })
    )(orderId)
  );

  expect(fulfilled).toEqual([orderId]);
});
