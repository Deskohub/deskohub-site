import { describe, expect, test } from "bun:test";
import { Duration, Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { marketingPreferencesAtom } from "../account/legal/marketing-preferences";
import { referralsAtom } from "../account/referrals/referrals";
import { reservationHistoryAtom } from "../account/reservations/reservations-list-state";
import {
  AccountReadBudget,
  accountReadAllowance,
  allowsAutomaticRefresh,
  automaticRefreshReserve,
  spendRead,
} from "./account-read-budget";
import {
  makeFakeCustomerData,
  remainingAccountReads,
  settle,
} from "./testing/customer-data-test-registry";

describe("the read budget window", () => {
  test("drops expired reads when spending, so the window stays bounded", () => {
    const at = (millis: number) => ({
      monotonicMillis: millis,
      wallMillis: millis,
    });
    const now = at(31 * 60_000);
    expect(spendRead([at(0), at(1), at(2)], now)).toEqual([now]);
  });
});

describe("allowsAutomaticRefresh", () => {
  test("stops automatic refreshes below the reserve", () => {
    expect(allowsAutomaticRefresh(automaticRefreshReserve)).toBe(true);
    expect(allowsAutomaticRefresh(automaticRefreshReserve - 1)).toBe(false);
  });
});

describe("AccountReadBudget", () => {
  test("never goes below zero", async () => {
    const remaining = await Effect.gen(function* () {
      const budget = yield* AccountReadBudget;
      for (let read = 0; read <= accountReadAllowance.reads; read += 1) {
        yield* budget.spend;
      }
      return yield* budget.remaining;
    }).pipe(Effect.provide(AccountReadBudget.Default), Effect.runPromise);

    expect(remaining).toBe(0);
  });

  test("frees each spent read exactly when its window ends", async () => {
    const remaining = await Effect.gen(function* () {
      const budget = yield* AccountReadBudget;
      yield* budget.spend;
      yield* TestClock.adjust("10 minutes");
      yield* budget.spend;
      yield* TestClock.adjust(Duration.millis(20 * 60_000 - 1));
      const beforeExpiry = yield* budget.remaining;
      yield* TestClock.adjust(Duration.millis(1));
      const atExpiry = yield* budget.remaining;
      return [beforeExpiry, atExpiry];
    }).pipe(
      Effect.provide(
        Layer.mergeAll(AccountReadBudget.Default, TestClock.layer())
      ),
      Effect.runPromise
    );

    expect(remaining).toEqual([
      accountReadAllowance.reads - 2,
      accountReadAllowance.reads - 1,
    ]);
  });
});

// Opening the app reads the account and both lists; a booking the history, the
// order ten times, then the history; coming back to My bookings both lists. A
// review left unpaid reads the history once, if the automatic reads allow it.
describe("a day with two bookings and three looks at each door code", () => {
  const opening = 3;
  const bookingWithoutChecks = 3;
  const checks = 9;
  const lists = 2;
  const looks = 3;

  /** The day's reads, and its payment checks that the reserve held back. */
  const dayWith = (reviewsLeft: number) => {
    let spent = opening;
    let skippedChecks = 0;
    const readsItself = () => {
      const allowed = allowsAutomaticRefresh(
        accountReadAllowance.reads - spent
      );
      if (allowed) spent += 1;
      return allowed;
    };
    for (let booking = 0; booking < 2; booking += 1) {
      if (booking === 1) {
        for (let left = 0; left < reviewsLeft; left += 1) readsItself();
      }
      spent += bookingWithoutChecks;
      for (let check = 0; check < checks; check += 1) {
        if (!readsItself()) skippedChecks += 1;
      }
      spent += lists + looks;
    }
    return { spent, skippedChecks };
  };

  test.each([0, 1])(
    "fits with %d reviews left unpaid, every payment check included",
    (reviewsLeft) => {
      const { spent, skippedChecks } = dayWith(reviewsLeft);
      expect(skippedChecks).toBe(0);
      expect(spent).toBeLessThanOrEqual(accountReadAllowance.reads);
    }
  );

  test.each([2, 5, 8])(
    "with %d reviews left unpaid, still leaves the customer every look",
    (reviewsLeft) => {
      expect(dayWith(reviewsLeft).spent).toBeLessThanOrEqual(
        accountReadAllowance.reads
      );
    }
  );
});

describe("the account read allowance", () => {
  // The server's `account-read` budget in
  // apps/deskohub-workspace/features/customer-api/customer-request-budget.ts.
  test("mirrors the server's account read budget: 40 reads per 30 minutes", () => {
    expect(accountReadAllowance.reads).toBe(40);
    expect(Duration.toMinutes(accountReadAllowance.window)).toBe(30);
  });

  type Registry = ReturnType<typeof makeFakeCustomerData>["registry"];
  test.each([
    [
      "the reservation history",
      (r: Registry) => settle(r, reservationHistoryAtom),
      1,
    ],
    [
      "marketing consent",
      (r: Registry) => settle(r, marketingPreferencesAtom),
      0,
    ],
    ["referrals", (r: Registry) => settle(r, referralsAtom), 0],
  ] as const)(
    "counts reading %s as %d account reads, as the server does",
    async (_name, read, reads) => {
      const data = makeFakeCustomerData("linked");
      const before = await remainingAccountReads(data.registry);

      await read(data.registry);

      expect(before - (await remainingAccountReads(data.registry))).toBe(reads);
    }
  );
});
