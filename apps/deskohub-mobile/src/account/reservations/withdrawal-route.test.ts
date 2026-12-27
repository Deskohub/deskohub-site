import { expect, test } from "bun:test";
import type { CustomerReservationOrderId } from "@deskohub/workspace-customer-api";
import { StackRouter } from "expo-router/build/layouts/stack-router";
import { sampleOrderIds } from "../../customer-api/testing/sample-fixtures";
import { withdrawalRoute } from "./withdrawal-route";

// The signed-in stack, whose `reservations` group holds the PIN and withdrawal
// screens and has the open booking's ID among its params.
const routeNames = ["(tabs)", "reservations"];
const reservationsOf = (key: string, orderId: CustomerReservationOrderId) => ({
  key,
  name: "reservations",
  params: { orderId },
});
const opened = (routes: ReadonlyArray<{ key: string; name: string }>) => ({
  key: "account",
  type: "stack" as const,
  stale: false as const,
  index: routes.length - 1,
  routeKeySeq: routes.length,
  routeNames,
  routes: [...routes],
  preloadedRoutes: [],
});
type Opened = ReturnType<typeof opened>;

/** Opens the withdrawal as `router.push` does, in the installed router. */
const push = (state: Opened, orderId: CustomerReservationOrderId): Opened => {
  const [{ params }, { dangerouslySingular }] = withdrawalRoute(orderId);
  const result = StackRouter({}).getStateForAction(
    state,
    {
      type: "PUSH",
      payload: { name: "reservations", params, singular: dangerouslySingular },
    } as never,
    { routeNames, routeGetIdList: {} }
  );
  if (typeof result !== "object") throw new Error("The router refused it");
  return result.state as Opened;
};
const keys = (state: Opened) => state.routes.map(({ key }) => key);

test("Back from a withdrawal returns to the list, not to another booking's PIN left open", () => {
  const before = opened([
    { key: "tabs-1", name: "(tabs)" },
    reservationsOf("old-pin-2", sampleOrderIds.past),
    { key: "list-3", name: "(tabs)" },
  ]);
  const after = push(before, sampleOrderIds.fulfilled);
  expect(keys(after).slice(0, -1)).toEqual(keys(before));
  expect(after.routes.at(-1)?.name).toBe("reservations");
});

test("a second tap returns to the withdrawal already open", () => {
  const once = push(
    opened([{ key: "tabs-1", name: "(tabs)" }]),
    sampleOrderIds.fulfilled
  );
  expect(keys(push(once, sampleOrderIds.fulfilled))).toEqual(keys(once));
});
