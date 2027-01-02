import { expect, test } from "bun:test";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Effect, Exit, Option } from "effect";
import { PaidFulfillmentPendingError } from "../features/checkout/backend/fulfillment/paid-fulfillment-queue-consumer";
import { consumePaidOrderMessage } from "./paid-fulfillment-triggers";

const orderId = workspaceReservationIdSchema.make(
  "00000000-0000-4000-8000-000000000001"
);

/** Consumes one message naming a paid order of `kind`. */
const consume = async (
  kind: "pass" | "reservation",
  outcome: Effect.Effect<void, string> = Effect.void
) => {
  const ran: string[] = [];
  const run = (what: string) =>
    Effect.andThen(
      Effect.sync(() => ran.push(what)),
      outcome
    );
  const exit = await Effect.runPromiseExit(
    consumePaidOrderMessage({
      findPassPurchase: (id) =>
        Effect.succeed(
          kind === "pass" ? Option.some(orderIdSchema.make(id)) : Option.none()
        ),
      deliverPassPurchase: (id) => run(`pass ${id}`),
      fulfillReservation: (message) => run(`reservation ${message.orderId}`),
    })({ orderId })
  );
  return { ran, exit };
};

test.each(["pass", "reservation"] as const)(
  "a paid order's message runs only what a %s needs",
  async (kind) => {
    const { ran, exit } = await consume(kind);
    expect(ran).toEqual([`${kind} ${orderId}`]);
    expect(Exit.isSuccess(exit)).toBe(true);
  }
);

test("a pass delivery that fails is redelivered with backoff", async () => {
  const { exit } = await consume("pass", Effect.fail("dotypos unavailable"));
  const failure = Exit.findErrorOption(exit);
  expect(Option.getOrUndefined(failure)).toBeInstanceOf(
    PaidFulfillmentPendingError
  );
});
