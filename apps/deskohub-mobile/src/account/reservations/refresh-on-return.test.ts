import {
  afterEach,
  beforeEach,
  expect,
  mock,
  setSystemTime,
  test,
} from "bun:test";
import { Option } from "effect";
import type { AtomRegistry } from "effect/reactivity";
import { automaticRefreshReserve } from "../../customer-api/account-read-budget";
import { CustomerViewError } from "../../customer-api/customer-view-error";
import {
  makeFakeCustomerData,
  remainingAccountReads,
  settle,
} from "../../customer-api/testing/customer-data-test-registry";
import { expoRouterStandIn } from "../../testing/expo-router-stand-in";
import { invitedReservationsAtom } from "./invited-reservations";
import { reservationHistoryAtom } from "./reservations-list-state";

mock.module("expo-router", () => expoRouterStandIn());
const { refreshBookingOnReturnAtom, refreshOnReturnAtom } = await import(
  "./refresh-on-return"
);

const start = new Date("2027-01-04T08:00:00Z");
const seconds = (count: number) => {
  setSystemTime(new Date(start.getTime() + count * 1000));
};
const reads = [reservationHistoryAtom, invitedReservationsAtom] as const;

beforeEach(() => seconds(0));
afterEach(() => {
  setSystemTime();
});

/** A screen whose reservations were read at 0 seconds. */
const openScreen = async () => {
  const data = makeFakeCustomerData("linked");
  const { registry, workspace } = data;
  const settleReads = async () => {
    await settle(registry, reservationHistoryAtom);
    await settle(registry, invitedReservationsAtom);
  };
  registry.mount(reservationHistoryAtom);
  registry.mount(invitedReservationsAtom);
  registry.mount(refreshOnReturnAtom);
  await settleReads();
  const comeBack = async () => {
    registry.set(refreshOnReturnAtom, reads);
    await settle(registry, refreshOnReturnAtom);
    await settleReads();
  };
  const count = (name: string) =>
    workspace.calls.filter((call) => call === name).length;
  return { ...data, comeBack, count };
};

const spendReads = async (
  registry: AtomRegistry.AtomRegistry,
  left: number
) => {
  while ((await remainingAccountReads(registry)) > left) {
    registry.refresh(reservationHistoryAtom);
    await settle(registry, reservationHistoryAtom);
  }
};

test("coming back reads the reservations again only once they are a minute old", async () => {
  const { registry, comeBack, count } = await openScreen();

  seconds(59);
  await comeBack();
  expect(count("listReservations")).toBe(1);

  seconds(60);
  await comeBack();
  await comeBack();
  expect(count("listReservations")).toBe(2);
  expect(count("listInvitedReservations")).toBe(2);
  registry.dispose();
});

test("returns never spend the reads kept for the customer", async () => {
  const { registry, comeBack } = await openScreen();

  // A customer coming back every minute for the whole budget window.
  for (let minute = 1; minute < 30; minute += 1) {
    seconds(minute * 60);
    await comeBack();
  }

  expect(await remainingAccountReads(registry)).toBeGreaterThanOrEqual(
    automaticRefreshReserve - 1
  );
  registry.dispose();
});

test("one read of the two stops at the reserve", async () => {
  const { registry, comeBack, count } = await openScreen();
  await spendReads(registry, automaticRefreshReserve);
  const before = count("listReservations");

  seconds(60);
  await comeBack();

  expect(count("listReservations")).toBe(before + 1);
  expect(count("listInvitedReservations")).toBe(1);
  registry.dispose();
});

test("a failed return isn't repeated within the minute", async () => {
  const { registry, workspace, comeBack, count } = await openScreen();
  workspace.fail("listReservations", "service-unavailable", 5);

  seconds(60);
  await comeBack();
  seconds(90);
  await comeBack();
  expect(count("listReservations")).toBe(2);

  seconds(120);
  await comeBack();
  expect(count("listReservations")).toBe(3);
  registry.dispose();
});

test("a refused read waits for the time the server named", async () => {
  const { registry, workspace, comeBack, count } = await openScreen();
  workspace.rateLimitedUntil = new Date(
    start.getTime() + 600_000
  ).toISOString();
  workspace.fail("listReservations", "rate-limited");

  seconds(60);
  await comeBack();
  seconds(300);
  await comeBack();
  expect(count("listReservations")).toBe(2);

  seconds(600);
  await comeBack();
  expect(count("listReservations")).toBe(3);
  registry.dispose();
});

test("an open booking is read again once a minute old, unless refused or out of reads", async () => {
  const { registry } = await openScreen();
  registry.mount(refreshBookingOnReturnAtom);
  let reads = 0;
  const comeBack = async (
    failure: Option.Option<CustomerViewError> = Option.none()
  ) => {
    registry.set(refreshBookingOnReturnAtom, {
      since: start.getTime(),
      failure,
      read: () => {
        reads += 1;
      },
    });
    await settle(registry, refreshBookingOnReturnAtom);
  };

  seconds(59);
  await comeBack();
  expect(reads).toBe(0);
  seconds(60);
  await comeBack(
    Option.some(
      CustomerViewError.RateLimited({
        retryAt: new Date(start.getTime() + 61_000).toISOString(),
      })
    )
  );
  expect(reads).toBe(0);
  await comeBack();
  expect(reads).toBe(1);
  await spendReads(registry, automaticRefreshReserve - 1);
  await comeBack();
  expect(reads).toBe(1);
  registry.dispose();
});
