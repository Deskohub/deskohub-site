import { useAtomSet } from "@effect/atom-react";
import { Clock, Duration, Effect, Option } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useEffectEvent, useRef } from "react";
import {
  AccountReadBudget,
  allowsAutomaticRefresh,
} from "../../customer-api/account-read-budget";
import {
  accountAtom,
  customerDataRuntime,
} from "../../customer-api/customer-data-runtime";
import {
  type CustomerRequestFailure,
  CustomerViewError,
  viewErrorOf,
} from "../../customer-api/customer-view-error";
import { parseInstant } from "../../i18n/date-time-format";
import { onAppReturn } from "../../platform/app-return";
import { invitedReservationsAtom } from "./invited-reservations";
import { reservationHistoryAtom } from "./reservations-list-state";

/** How old a read must be before returning to a screen reads it again. */
export const returnRefreshAge = Duration.seconds(60);

type AccountReadAtom = Atom.Atom<
  AsyncResult.AsyncResult<unknown, CustomerRequestFailure>
>;

/** When the value on screen was read; never, for a read that has none. */
const readAt = (result: AsyncResult.AsyncResult<unknown, unknown>): number => {
  if (AsyncResult.isSuccess(result)) return result.timestamp;
  return AsyncResult.isFailure(result)
    ? Option.match(result.previousSuccess, {
        onNone: () => 0,
        onSome: ({ timestamp }) => timestamp,
      })
    : 0;
};

/** The server named a time before which it refuses this read. */
const isRefusedAt = (error: CustomerViewError, now: number) =>
  CustomerViewError.$is("RateLimited")(error) &&
  Option.exists(
    Option.flatMap(Option.fromUndefinedOr(error.retryAt), parseInstant),
    (retryAt) => retryAt.epochMilliseconds > now
  );

const isOutOfDate = (
  result: AsyncResult.AsyncResult<unknown, CustomerRequestFailure>,
  now: number
) =>
  // The first read, or one under way, already brings the answer.
  !AsyncResult.isInitial(result) &&
  !result.waiting &&
  now - readAt(result) >= Duration.toMillis(returnRefreshAge) &&
  !(
    AsyncResult.isFailure(result) && isRefusedAt(viewErrorOf(result.cause), now)
  );

/** When a return last read anything, so failed reads aren't repeated sooner. */
const lastReturnReadAtom = Atom.make(0).pipe(Atom.keepAlive);

/**
 * Reads again those of `atoms`, in order, whose answer is out of date. Each is
 * an account read, so returns stop reading while the reserve kept for the
 * customer's own taps would be touched (`allowsAutomaticRefresh`).
 */
export const refreshOnReturnAtom = customerDataRuntime.fn(
  (atoms: ReadonlyArray<AccountReadAtom>, get) =>
    Effect.Do.pipe(
      Effect.bind("now", () => Clock.currentTimeMillis),
      Effect.bind("remaining", () =>
        Effect.flatMap(
          Effect.service(AccountReadBudget),
          (budget) => budget.remaining
        )
      ),
      Effect.flatMap(({ now, remaining }) =>
        Effect.sync(() => {
          const sinceLast = now - get.registry.get(lastReturnReadAtom);
          if (sinceLast < Duration.toMillis(returnRefreshAge)) return;
          const due = atoms
            .filter((atom) => isOutOfDate(get.registry.get(atom), now))
            .filter((_, index) => allowsAutomaticRefresh(remaining - index));
          if (due.length === 0) return;
          get.registry.set(lastReturnReadAtom, now);
          for (const atom of due) get.registry.refresh(atom);
        })
      )
    )
);

const listReads = [reservationHistoryAtom, invitedReservationsAtom] as const;
// The list can't be read before the account says it may be.
const accountReads = [accountAtom, invitedReservationsAtom] as const;

/**
 * Keeps a screen that lists reservations true: coming back to it from another
 * screen or tab, or to the app, reads them again once they are out of date.
 */
export const useRefreshReservationsOnReturn = (available: boolean) => {
  const refresh = useAtomSet(refreshOnReturnAtom);
  useFocusEffect(
    useCallback(() => {
      const refreshList = () => refresh(available ? listReads : accountReads);
      refreshList();
      return onAppReturn(refreshList);
    }, [available, refresh])
  );
};

/** What decides whether returning to an open booking reads it again. */
interface OpenBookingRead {
  /** When it was last read, or last asked for. */
  readonly since: number;
  /** Why its last read failed, if it did. */
  readonly failure: Option.Option<CustomerViewError>;
  readonly read: () => void;
}

/** Reads an open booking again, under the rules of `refreshOnReturnAtom`. */
export const refreshBookingOnReturnAtom = customerDataRuntime.fn(
  ({ since, failure, read }: OpenBookingRead) =>
    Effect.Do.pipe(
      Effect.bind("now", () => Clock.currentTimeMillis),
      Effect.bind("remaining", () =>
        Effect.flatMap(
          Effect.service(AccountReadBudget),
          (budget) => budget.remaining
        )
      ),
      Effect.flatMap(({ now, remaining }) =>
        Effect.sync(() => {
          if (
            now - since >= Duration.toMillis(returnRefreshAge) &&
            !Option.exists(failure, (error) => isRefusedAt(error, now)) &&
            allowsAutomaticRefresh(remaining)
          )
            read();
        })
      )
    )
);

/**
 * Keeps an open booking true: coming back to the app or its window after the
 * booking stopped checking on its own reads it again. `order` is what was
 * last read; `read` starts the screen's visit again.
 */
export const useRefreshBookingOnReturn = ({
  order,
  stopped,
  failure,
  read,
}: {
  readonly order: unknown;
  readonly stopped: boolean;
  readonly failure: Option.Option<CustomerViewError>;
  readonly read: () => void;
}) => {
  const refresh = useAtomSet(refreshBookingOnReturnAtom);
  const since = useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: each answer is a new order, which restarts its age.
  useEffect(() => {
    since.current = Date.now();
  }, [order]);
  const returned = useEffectEvent(() => {
    if (!stopped) return;
    refresh({
      since: since.current,
      failure,
      read: () => {
        since.current = Date.now();
        read();
      },
    });
  });
  useFocusEffect(useCallback(() => onAppReturn(() => returned()), []));
};
