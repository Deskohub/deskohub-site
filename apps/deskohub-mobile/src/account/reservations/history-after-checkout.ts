import { Effect, Option, Schedule } from "effect";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import {
  AccountReadBudget,
  allowsAutomaticRefresh,
} from "../../customer-api/account-read-budget";
import { customerDataRuntime } from "../../customer-api/customer-data-runtime";
import { reservationHistoryAtom } from "./reservations-list-state";

/**
 * The reservations as last read, or none while nothing shows them: they are
 * then read when something does.
 */
const lastRead = (registry: AtomRegistry.AtomRegistry) =>
  registry.getNodes().has(reservationHistoryAtom)
    ? Option.some(AsyncResult.value(registry.get(reservationHistoryAtom)))
    : Option.none();

/** Whether the reservations, where they are shown, lack the held order. */
export const historyLacksHeldOrder = (
  registry: AtomRegistry.AtomRegistry,
  orderId: string
): boolean =>
  Option.exists(
    lastRead(registry),
    (list) =>
      !Option.exists(list, ({ groups }) =>
        Object.values(groups)
          .flat()
          .some(
            (reservation) =>
              reservation.orderId === orderId &&
              reservation.status === "pending"
          )
      )
  );

/** Whether the reservations are shown and weren't read since this call. */
export const historyUnreadSince = (registry: AtomRegistry.AtomRegistry) => {
  const before = Option.flatten(lastRead(registry));
  return () =>
    Option.exists(
      lastRead(registry),
      (list) => Option.getOrUndefined(list) === Option.getOrUndefined(before)
    );
};

// Asks only this app's own count, never the server.
const allowanceChecks = Schedule.spaced("5 seconds");

/**
 * Reads the reservations again for as long as `owed` says that a booking made
 * them out of date: at once, or, while only the reads kept for the customer
 * are left, as soon as there are more. A refresh by the customer settles it
 * too.
 */
export const readHistoryWhenAllowedAtom = Atom.keepAlive(
  customerDataRuntime.fn((owed: () => boolean, get) =>
    Effect.flatMap(Effect.service(AccountReadBudget), (budget) =>
      budget.remaining.pipe(
        Effect.repeat({
          until: (remaining) => allowsAutomaticRefresh(remaining) || !owed(),
          schedule: allowanceChecks,
        }),
        Effect.andThen(
          Effect.sync(() => {
            if (owed()) get.registry.refresh(reservationHistoryAtom);
          })
        )
      )
    )
  )
);
