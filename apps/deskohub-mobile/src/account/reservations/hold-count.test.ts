import { expect, mock, test } from "bun:test";
import { Effect } from "effect";
import {
  AccountReadBudget,
  automaticRefreshReserve,
} from "../../customer-api/account-read-budget";
import { customerDataRuntime } from "../../customer-api/customer-data-runtime";
import {
  makeFakeCustomerData,
  remainingAccountReads,
  settle,
} from "../../customer-api/testing/customer-data-test-registry";
import { expoRouterStandIn } from "../../testing/expo-router-stand-in";

mock.module("expo-router", () => expoRouterStandIn());
const { readHoldAtom } = await import("./hold-count");

const spendReadAtom = customerDataRuntime.fn<void>()(() =>
  Effect.flatMap(Effect.service(AccountReadBudget), (budget) => budget.spend)
);

test("a hold at zero never takes the reads kept for the customer", async () => {
  const { registry } = makeFakeCustomerData("linked");
  registry.mount(readHoldAtom);
  registry.mount(spendReadAtom);
  let asked = 0;
  const ask = async () => {
    registry.set(readHoldAtom, () => {
      asked += 1;
    });
    await settle(registry, readHoldAtom);
  };
  while ((await remainingAccountReads(registry)) > automaticRefreshReserve) {
    registry.set(spendReadAtom, undefined);
    await settle(registry, spendReadAtom);
  }

  await ask();
  expect(asked).toBe(1);

  registry.set(spendReadAtom, undefined);
  await settle(registry, spendReadAtom);
  await ask();
  expect(asked).toBe(1);
});
