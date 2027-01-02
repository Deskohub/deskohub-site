import "@/shared/testing/workspace-test-env";

import { expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import type { OrderId } from "@/features/order";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import { unlimitedPassDays } from "../pass-offer";
import {
  openRenewalScenario,
  type RenewalScenario,
} from "./unlimited-renewal.test-utils";

const it = test.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL);

/** An Unlimited pass that is paid for, and that no process has delivered. */
const withPaidPass =
  (
    check: (
      scenario: RenewalScenario,
      orderId: OrderId,
      fulfillmentState: () => Promise<unknown>
    ) => Promise<void>
  ) =>
  async () => {
    const scenario = await openRenewalScenario();
    try {
      const orderId = await scenario.buyUndelivered(
        plainDateStringSchema.make("2034-03-01")
      );
      // The scenario's own first pass confirmed its days too.
      scenario.confirmedDays.length = 0;
      await check(scenario, orderId, async () => {
        const { rows } = await scenario.suite.pool.query(
          "select fulfillment_state from orders where id = $1",
          [orderId]
        );
        return rows[0]?.fulfillment_state;
      });
    } finally {
      await scenario.close();
    }
  };

const expectDeliveredOnce = (scenario: RenewalScenario, orderId: OrderId) => {
  expect(new Set(scenario.confirmedDays).size).toBe(unlimitedPassDays);
  expect(new Set(scenario.sent.map((mail) => mail.idempotencyKey))).toEqual(
    new Set([`entry-pack-purchase:${orderId}`])
  );
};

it(
  "the website, the request and the queued task deliver one Unlimited pass once between them",
  withPaidPass(async (scenario, orderId, fulfillmentState) => {
    const runs = await Promise.all([
      scenario.deliver(orderId),
      scenario.deliver(orderId),
      scenario.deliver(orderId),
    ]);
    expect(runs.every(Exit.isSuccess)).toBe(true);
    // A redelivered message and the website's late run find it done.
    await scenario.deliver(orderId);

    expect(await fulfillmentState()).toBe("fulfilled");
    expectDeliveredOnce(scenario, orderId);
    expect(scenario.confirmedDays).toHaveLength(unlimitedPassDays);
    expect(scenario.sent).toHaveLength(1);
  })
);

it(
  "another process finishes an Unlimited pass whose delivery stopped between two days",
  withPaidPass(async (scenario, orderId, fulfillmentState) => {
    scenario.world.onDayConfirmed = Effect.suspend(() =>
      scenario.confirmedDays.length > 5 ? Effect.interrupt : Effect.void
    );
    expect(Exit.isFailure(await scenario.deliver(orderId))).toBe(true);
    expect(await fulfillmentState()).toBe("not_started");
    expect(scenario.sent).toEqual([]);

    scenario.world.onDayConfirmed = undefined;
    await Promise.all([scenario.deliver(orderId), scenario.deliver(orderId)]);

    expect(await fulfillmentState()).toBe("fulfilled");
    // Confirming a day again that the stopped run confirmed changes nothing.
    expectDeliveredOnce(scenario, orderId);
    expect(scenario.sent).toHaveLength(1);
  })
);

it(
  "a receipt repeated after a stop carries the key of the first one",
  withPaidPass(async (scenario, orderId, fulfillmentState) => {
    scenario.world.onMail = Effect.interrupt;
    expect(Exit.isFailure(await scenario.deliver(orderId))).toBe(true);
    expect(await fulfillmentState()).toBe("not_started");

    scenario.world.onMail = undefined;
    await Promise.all([scenario.deliver(orderId), scenario.deliver(orderId)]);

    expect(await fulfillmentState()).toBe("fulfilled");
    expectDeliveredOnce(scenario, orderId);
    expect(scenario.confirmedDays).toHaveLength(unlimitedPassDays);
    expect(scenario.sent).toHaveLength(2);
  })
);
