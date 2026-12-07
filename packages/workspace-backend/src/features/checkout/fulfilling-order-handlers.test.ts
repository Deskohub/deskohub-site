import { expect, test } from "bun:test";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Effect, Exit } from "effect";
import {
  boundRequestFulfillment,
  RequestFulfillmentError,
} from "./fulfilling-order-handlers";

const orderId = workspaceReservationIdSchema.make(
  "01a24fb1-f37f-75c0-a1e4-8189ed2a94ca"
);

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
