import { expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { reservationIdForOrder } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { ConfigProvider, Effect, Exit, Fiber, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { capturedCloudLog } from "../../shared/testing/cloud-log-fixtures";
import { StandaloneBackendHost } from "../../standalone-backend-host";
import { paidFulfillmentTopic } from "./backend/fulfillment/paid-fulfillment-queue-publication";
import {
  boundRequestFulfillment,
  containerPaymentChannel,
  RequestFulfillmentError,
} from "./container-payment-channel";

const orderId = reservationIdForOrder(
  orderIdSchema.make("01a24fb1-f37f-75c0-a1e4-8189ed2a94ca")
);

type CloudTasksAnswer = 200 | 503 | "already exists" | "hangs";

/** Publishes one message to a Cloud Tasks that gives `answers` in turn. */
const publishTo = (answers: readonly CloudTasksAnswer[]) => {
  const given: CloudTasksAnswer[] = [];
  const messages: unknown[] = [];
  const { lines, layer: log } = capturedCloudLog();
  const fetch = Object.assign(
    async (url: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(url)).hostname === "metadata.google.internal") {
        return Response.json({ access_token: "test-token", expires_in: 3600 });
      }
      const answer = answers[given.length] ?? 200;
      given.push(answer);
      messages.push(JSON.parse(await new Response(init?.body).text()));
      if (answer === "hangs") return new Promise<Response>(() => undefined);
      return answer === "already exists"
        ? Response.json(
            { error: { code: 409, status: "ALREADY_EXISTS" } },
            { status: 409 }
          )
        : Response.json({}, { status: answer });
    },
    { preconnect: globalThis.fetch.preconnect }
  );
  const publishing = paidFulfillmentTopic.publish({ orderId }).pipe(
    Effect.provide(
      Layer.merge(containerPaymentChannel.publisher, log).pipe(
        Layer.provide(StandaloneBackendHost)
      )
    ),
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
  return { given, messages, lines, publishing };
};

test("a follow-up message Cloud Tasks refuses once is sent again", async () => {
  const { given, publishing } = publishTo([503]);
  await Effect.runPromise(publishing);
  expect(given).toEqual([503, 200]);
});

test("a refused message that Cloud Tasks had kept counts as sent, under one name", async () => {
  const { given, messages, lines, publishing } = publishTo([
    503,
    "already exists",
  ]);
  await Effect.runPromise(publishing);
  expect(given).toEqual([503, "already exists"]);
  expect(messages[0]).toMatchObject({ task: { name: expect.any(String) } });
  expect(messages[1]).toEqual(messages[0]);
  expect(lines).toEqual([]);
});

test("a Cloud Tasks that hangs holds a payment for ten seconds, retries included", async () => {
  const { given, lines, publishing } = publishTo([
    "hangs",
    "hangs",
    "hangs",
    "hangs",
  ]);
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
  const errors = lines.filter((line) => line.includes('"ERROR"'));
  expect(errors).toHaveLength(1);
  expect(errors[0]).toContain('"QueueMessageSendError"');
  expect(errors[0]).toContain('"TimeoutError"');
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
