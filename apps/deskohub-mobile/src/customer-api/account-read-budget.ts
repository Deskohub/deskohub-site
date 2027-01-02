import {
  Clock,
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Option,
  Ref,
} from "effect";

/**
 * The server lets one account make 40 account reads per 30 minutes (the
 * account, the reservation history, an order's status and its door code
 * share them) and answers 429 after that. Consent, referrals and the invoice
 * spend a budget of their own. The app keeps its own advisory count so
 * automatic refreshes stop well before the customer's own taps hit the limit.
 */
export const accountReadAllowance = {
  reads: 40,
  window: Duration.minutes(30),
} as const;

/**
 * Automatic refreshes run only while at least this many reads are left, so
 * the last of them leaves one fewer to the customer's own taps.
 */
export const automaticRefreshReserve = 8;

/** When each read in the current window was spent, oldest first. */
type ReadBudgetWindow = ReadonlyArray<number>;

const windowMillis = Duration.toMillis(accountReadAllowance.window);

const liveReads = (window: ReadBudgetWindow, now: number) =>
  window.filter((spentAt) => now - spentAt < windowMillis);

export const spendRead = (
  window: ReadBudgetWindow,
  now: number
): ReadBudgetWindow => [...liveReads(window, now), now];

const remainingReads = (window: ReadBudgetWindow, now: number) =>
  Math.max(0, accountReadAllowance.reads - liveReads(window, now).length);

export const allowsAutomaticRefresh = (remaining: number) =>
  remaining >= automaticRefreshReserve;

interface IAccountReadBudget {
  /** Counts one account read against the signed-in account. */
  readonly spend: Effect.Effect<void>;
  /**
   * Reads left in the current window, as far as this app has counted; none
   * while the server refuses them.
   */
  readonly remaining: Effect.Effect<number>;
  /** The server refuses the account's reads until `instant`. */
  readonly refuseUntil: (instant: DateTime.DateTime) => Effect.Effect<void>;
  /** Until when the server refuses the account's reads, while it does. */
  readonly refusedUntil: Effect.Effect<Option.Option<DateTime.Utc>>;
}

const makeAccountReadBudget = Effect.gen(function* () {
  const window = yield* Ref.make<ReadBudgetWindow>([]);
  const refusal = yield* Ref.make(Option.none<DateTime.Utc>());

  const refusedUntil = Effect.Do.pipe(
    Effect.bind("now", () => DateTime.now),
    Effect.bind("until", () => Ref.get(refusal)),
    Effect.map(({ now, until }) =>
      Option.filter(until, DateTime.isGreaterThan(now))
    )
  );

  return {
    spend: Effect.flatMap(Clock.currentTimeMillis, (now) =>
      Ref.update(window, (spent) => spendRead(spent, now))
    ),
    remaining: Effect.Do.pipe(
      Effect.bind("now", () => Clock.currentTimeMillis),
      Effect.bind("refused", () => refusedUntil),
      Effect.bind("spent", () => Ref.get(window)),
      Effect.map(({ now, refused, spent }) =>
        Option.isSome(refused) ? 0 : remainingReads(spent, now)
      )
    ),
    // The server never refuses for longer than the window; a device clock
    // behind the server's must not make it so.
    refuseUntil: (instant: DateTime.DateTime) =>
      Effect.flatMap(DateTime.now, (now) =>
        Ref.set(
          refusal,
          Option.some(
            DateTime.min(
              DateTime.toUtc(instant),
              DateTime.addDuration(now, accountReadAllowance.window)
            )
          )
        )
      ),
    refusedUntil,
  };
});

/**
 * The signed-in account's advisory read count, and the time the server named
 * when it last refused a read. The data runtime is built per account, so each
 * account starts with its own.
 */
export class AccountReadBudget extends Context.Service<
  AccountReadBudget,
  IAccountReadBudget
>()("AccountReadBudget") {
  static Default = Layer.effect(this, makeAccountReadBudget);
}
