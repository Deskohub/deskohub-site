import { DateTime, Effect, Option, Predicate } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { checkoutRequestAtom } from "../../booking/checkout/checkout-request";
import {
  type OpenOrders,
  openOrdersAtom,
  ordersAfterAnswer,
  settledByHistory,
} from "../../booking/checkout/open-orders";
import { CustomerApi } from "../../customer-api/customer-api.service";
import {
  accountAtom,
  customerDataRuntime,
} from "../../customer-api/customer-data-runtime";
import { customerRead } from "../../customer-api/customer-request";
import { workspaceNow } from "../../customer-api/workspace-clock";
import { withOpenOrders } from "./open-order-row";
import {
  noReservations,
  type ReservationGroups,
  reservationGroups,
} from "./reservation-list-model";
import { readSavedReservations, saveReservations } from "./reservations-cache";

/** What the Reservations list shows. */
export interface ReservationsList {
  readonly groups: ReservationGroups;
  /**
   * When the shown reservations were saved on this device, while the list
   * shows them instead of a fresh read (still loading, or the read failed);
   * none for a fresh read.
   */
  readonly savedAt: Option.Option<DateTime.Utc>;
  /** Whether a shown booking was sent for payment without a result yet. */
  readonly confirming?: boolean;
}

/** The reservations saved on this device, grouped as of now. Read once. */
export const savedReservationsAtom = customerDataRuntime.atom(
  Effect.Do.pipe(
    Effect.bind("saved", () => readSavedReservations),
    Effect.bind("now", () => DateTime.now),
    Effect.map(({ saved, now }) =>
      Option.map(
        saved,
        ({ savedAt, history }): ReservationsList => ({
          groups: reservationGroups(history, now),
          savedAt: Option.some(savedAt),
        })
      )
    )
  )
);

/**
 * GET /reservations (Dotypos-backed), saved on this device on success. Read
 * on mount and on a manual refresh only. When the account turns out to need
 * linking, the account is read again so the tab's gate follows.
 */
export const reservationHistoryAtom = customerDataRuntime.atom((get) =>
  Effect.service(CustomerApi).pipe(
    Effect.flatMap((api) => {
      const asked = get.registry.get(openOrdersAtom);
      return api.reservations
        .listReservations({ query: {} })
        .pipe(Effect.map((history) => ({ asked, history })));
    }),
    customerRead({ accountRead: true }),
    Effect.tap(({ asked, history }) =>
      Effect.map(workspaceNow, (now) =>
        get.registry.update(
          openOrdersAtom,
          ordersAfterAnswer({
            asked,
            now,
            settle: settledByHistory(
              [...history.current, ...history.past, ...history.unavailable],
              get.registry.get(checkoutRequestAtom)
            ),
          })
        )
      )
    ),
    Effect.map(({ history }) => history),
    // Saved only after the saved read, which may remove an unreadable or
    // expired entry: that removal must never delete this save.
    Effect.tap((history) =>
      get
        .resultOnce(savedReservationsAtom)
        .pipe(Effect.andThen(saveReservations(history)))
    ),
    Effect.tapError((error) =>
      Effect.sync(() => get.refresh(accountAtom)).pipe(
        Effect.when(
          Effect.succeed(
            Predicate.isTagged(error, "CustomerAccountLinkRequired")
          )
        )
      )
    ),
    Effect.bindTo("history"),
    Effect.bind("now", () => DateTime.now),
    Effect.map(
      ({ history, now }): ReservationsList => ({
        groups: reservationGroups(history, now),
        savedAt: Option.none(),
      })
    )
  )
);

/**
 * Stale while revalidate: the fresh read once it has succeeded (kept under a
 * failed refresh); before that, the saved reservations while the read is
 * loading or after it failed, with the failure; else the read itself.
 */
export const reservationsListResult = <E>(
  saved: AsyncResult.AsyncResult<Option.Option<ReservationsList>, never>,
  fresh: AsyncResult.AsyncResult<ReservationsList, E>
): AsyncResult.AsyncResult<ReservationsList, E> => {
  if (Option.isSome(AsyncResult.value(fresh))) return fresh;
  const shown = Option.flatten(AsyncResult.value(saved));
  if (AsyncResult.isInitial(fresh)) {
    return Option.match(shown, {
      onNone: () => fresh,
      onSome: (list) => AsyncResult.success(list, { waiting: true }),
    });
  }
  if (AsyncResult.isFailure(fresh)) {
    return Option.match(shown, {
      onNone: () => fresh,
      onSome: (list) =>
        AsyncResult.failure(fresh.cause, {
          previousSuccess: Option.some(AsyncResult.success(list)),
          waiting: fresh.waiting,
        }),
    });
  }
  return fresh;
};

/**
 * `result` with the app's own open orders, so one the last answer lacks is
 * still reached from the list. They also show when no list could be read.
 */
const withKnownOrders = <E>(
  result: AsyncResult.AsyncResult<ReservationsList, E>,
  orders: OpenOrders
): AsyncResult.AsyncResult<ReservationsList, E> => {
  if (orders.size === 0) return result;
  const known =
    AsyncResult.isFailure(result) && Option.isNone(result.previousSuccess)
      ? AsyncResult.failure<ReservationsList, E>(result.cause, {
          previousSuccess: Option.some(
            AsyncResult.success<ReservationsList, E>({
              groups: noReservations,
              savedAt: Option.none(),
            })
          ),
          waiting: result.waiting,
        })
      : result;
  return AsyncResult.map(known, (list) => ({
    ...list,
    ...withOpenOrders(list.groups, orders),
  }));
};

/** The Reservations list's data; refresh `reservationHistoryAtom` to reload. */
export const reservationsListAtom = Atom.make((get) =>
  withKnownOrders(
    reservationsListResult(
      get(savedReservationsAtom),
      get(reservationHistoryAtom)
    ),
    get(openOrdersAtom)
  )
);

// The account's result where it has no value yet: still loading, or failed.
const withoutValue = <E>(
  result: AsyncResult.AsyncResult<unknown, E>
): AsyncResult.AsyncResult<ReservationsList, E> =>
  AsyncResult.isFailure(result)
    ? AsyncResult.failure(result.cause, { waiting: result.waiting })
    : AsyncResult.initial(result.waiting);

/**
 * Before the account could be read (it is loading, or unreachable, as when
 * the app starts offline): the reservations saved on this device, under the
 * account's loading state or failure. Saved reservations exist only for an
 * account that could list them, and leave with the account on exit. Once the
 * account is read, its gate decides.
 */
export const savedReservationsBeforeAccountAtom = Atom.make((get) =>
  reservationsListResult(
    get(savedReservationsAtom),
    withoutValue(get(accountAtom))
  )
);
