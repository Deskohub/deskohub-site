import { DateTime, Effect, Option, Predicate, Stream } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { checkoutRequestAtom } from "../../booking/checkout/checkout-request";
import {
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
import {
  type ReservationGroups,
  type ReservationHistoryRows,
  reservationGroups,
} from "./reservation-list-model";
import { readSavedReservations, saveReservations } from "./reservations-cache";

/** A history of the account, read from the server or from this device. */
export interface ReservationsAnswer {
  readonly history: ReservationHistoryRows;
  /** When it was read. */
  readonly readAt: DateTime.Utc;
  /**
   * When it was saved on this device, while the list shows it instead of a
   * fresh read (still loading, or the read failed); none for a fresh read.
   */
  readonly savedAt: Option.Option<DateTime.Utc>;
}

/** What the Reservations list shows. */
export interface ReservationsList extends Pick<ReservationsAnswer, "savedAt"> {
  readonly groups: ReservationGroups;
}

/** The reservations saved on this device. Read once. */
export const savedReservationsAtom = customerDataRuntime.atom(
  Effect.Do.pipe(
    Effect.bind("saved", () => readSavedReservations),
    Effect.bind("readAt", () => DateTime.now),
    Effect.map(({ saved, readAt }) =>
      Option.map(
        saved,
        ({ savedAt, history }): ReservationsAnswer => ({
          history,
          readAt,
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
    Effect.tapError((error) =>
      Effect.sync(() => get.refresh(accountAtom)).pipe(
        Effect.when(
          Effect.succeed(
            Predicate.isTagged(error, "CustomerAccountLinkRequired")
          )
        )
      )
    ),
    Effect.bind("readAt", () => DateTime.now),
    Effect.bind("now", () => workspaceNow),
    Effect.map(({ asked, history, readAt, now }) => {
      const answer: ReservationsAnswer = {
        history,
        readAt,
        savedAt: Option.none(),
      };
      // The list shows in the same update that settles its orders, so none
      // of them is ever in neither, and before the device has saved it.
      Atom.batch(() => {
        get.setSelf(AsyncResult.success(answer));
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
        );
      });
      return { answer, history };
    }),
    // Saved only after the saved read, which may remove an unreadable or
    // expired entry: that removal must never delete this save.
    Effect.tap(({ history }) =>
      get
        .resultOnce(savedReservationsAtom)
        .pipe(Effect.andThen(saveReservations(history)))
    ),
    Effect.map(({ answer }) => answer)
  )
);

/**
 * Stale while revalidate: the fresh read once it has succeeded (kept under a
 * failed refresh); before that, the saved reservations while the read is
 * loading or after it failed, with the failure; else the read itself.
 */
export const reservationsListResult = <E>(
  saved: AsyncResult.AsyncResult<Option.Option<ReservationsAnswer>, never>,
  fresh: AsyncResult.AsyncResult<ReservationsAnswer, E>
): AsyncResult.AsyncResult<ReservationsAnswer, E> => {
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

/** The time the visits are placed by, read again while a list shows. */
const visitClockAtom = customerDataRuntime.atom(
  Stream.tick("30 seconds").pipe(Stream.mapEffect(() => DateTime.now))
);

/**
 * `answer` as the lists show it, with the orders the app knows: as of now, or
 * of its read when that is later. The known orders also show when no list
 * could be read.
 */
const shownList = <E>(
  get: Atom.AtomContext,
  answer: AsyncResult.AsyncResult<ReservationsAnswer, E>
): AsyncResult.AsyncResult<ReservationsList, E> => {
  const orders = get(openOrdersAtom);
  const tick = AsyncResult.value(get(visitClockAtom));
  const unread: ReservationsAnswer = {
    history: { current: [], past: [], unavailable: [] },
    readAt: Option.getOrElse(tick, DateTime.nowUnsafe),
    savedAt: Option.none(),
  };
  const known =
    orders.size > 0 &&
    AsyncResult.isFailure(answer) &&
    Option.isNone(answer.previousSuccess)
      ? AsyncResult.failure<ReservationsAnswer, E>(answer.cause, {
          previousSuccess: Option.some(AsyncResult.success(unread)),
          waiting: answer.waiting,
        })
      : answer;
  return AsyncResult.map(known, ({ history, readAt, savedAt }) => ({
    groups: reservationGroups(
      history,
      Option.match(tick, {
        onNone: () => readAt,
        onSome: (now) => DateTime.max(now, readAt),
      }),
      orders
    ),
    savedAt,
  }));
};

/** The Reservations list's data; refresh `reservationHistoryAtom` to reload. */
export const reservationsListAtom = Atom.make((get) =>
  shownList(
    get,
    reservationsListResult(
      get(savedReservationsAtom),
      get(reservationHistoryAtom)
    )
  )
);

// The account's result where it has no value yet: still loading, or failed.
const withoutValue = <E>(
  result: AsyncResult.AsyncResult<unknown, E>
): AsyncResult.AsyncResult<ReservationsAnswer, E> =>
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
  shownList(
    get,
    reservationsListResult(
      get(savedReservationsAtom),
      withoutValue(get(accountAtom))
    )
  )
);
