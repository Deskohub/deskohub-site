import { Context, Duration, Effect, Layer, Option, Ref } from "effect";
import {
  currentMoment,
  type Moment,
  millisBetween,
} from "../platform/elapsed-time";

/**
 * The server lets one account make 34 account reads per 30 minutes (the
 * account, the reservation lists and an order's status share them) and
 * answers 429 after that. Door codes, consent, referrals and the invoice spend
 * budgets of their own. The app keeps its own advisory count so automatic
 * refreshes stop well before the customer's own taps hit the limit.
 */
export const accountReadAllowance = {
  reads: 34,
  window: Duration.minutes(30),
} as const;

/**
 * Automatic refreshes run only while at least this many reads are left, so
 * the last of them leaves one fewer to the customer's own taps. With seven, a
 * day's second booking is still checked until its payment settles.
 */
export const automaticRefreshReserve = 7;

/**
 * The server answers 6 door code reads per account and 30 minutes. The app
 * asks on its own only while a PIN is about to show: freely while fewer than
 * three were spent, then, as with a device clock that runs ahead, only every
 * quarter of an hour. That takes at most four and leaves two to the customer.
 */
const automaticDoorCodeReads = {
  free: 3,
  spacing: Duration.minutes(15),
} as const;

/** When each read in the current window was spent, oldest first. */
type ReadBudgetWindow = ReadonlyArray<Moment>;

const windowMillis = Duration.toMillis(accountReadAllowance.window);

const liveReads = (window: ReadBudgetWindow, now: Moment) =>
  window.filter((spentAt) => millisBetween(spentAt, now) < windowMillis);

export const spendRead = (
  window: ReadBudgetWindow,
  now: Moment
): ReadBudgetWindow => [...liveReads(window, now), now];

const remainingReads = (window: ReadBudgetWindow, now: Moment) =>
  Math.max(0, accountReadAllowance.reads - liveReads(window, now).length);

export const allowsAutomaticRefresh = (remaining: number) =>
  remaining >= automaticRefreshReserve;

const allowsAutomaticDoorCodeRead = (spent: ReadBudgetWindow, now: Moment) => {
  const live = liveReads(spent, now);
  const last = live.at(-1);
  return (
    last === undefined ||
    live.length < automaticDoorCodeReads.free ||
    millisBetween(last, now) >=
      Duration.toMillis(automaticDoorCodeReads.spacing)
  );
};

/** A refusal as it was received, and how long the server said it lasts. */
interface Refusal {
  readonly receivedAt: Moment;
  readonly delay: Duration.Duration;
}

const refusalLeft = ({ receivedAt, delay }: Refusal, now: Moment) =>
  Option.liftPredicate(
    Duration.toMillis(delay) - millisBetween(receivedAt, now),
    (left) => left > 0
  ).pipe(Option.map(Duration.millis));

interface IAccountReadBudget {
  /** Counts one account read against the signed-in account. */
  readonly spend: Effect.Effect<void>;
  /**
   * Reads left in the current window, as far as this app has counted; none
   * while the server refuses them.
   */
  readonly remaining: Effect.Effect<number>;
  /** The server refuses the account's reads for `delay` from now. */
  readonly refuseFor: (delay: Duration.Duration) => Effect.Effect<void>;
  /** How much longer the server refuses the account's reads, while it does. */
  readonly refusalRemaining: Effect.Effect<Option.Option<Duration.Duration>>;
  /** Counts one door code read that may have spent the server's budget. */
  readonly spendDoorCode: Effect.Effect<void>;
  /** Whether the app may ask for a door code the customer didn't ask for. */
  readonly allowsAutomaticDoorCode: Effect.Effect<boolean>;
}

const makeAccountReadBudget = Effect.gen(function* () {
  const window = yield* Ref.make<ReadBudgetWindow>([]);
  const doorCodeSpends = yield* Ref.make<ReadBudgetWindow>([]);
  const refusal = yield* Ref.make(Option.none<Refusal>());

  const refusalRemaining = Effect.Do.pipe(
    Effect.bind("now", () => currentMoment),
    Effect.bind("held", () => Ref.get(refusal)),
    Effect.map(({ now, held }) =>
      Option.flatMap(held, (current) => refusalLeft(current, now))
    )
  );
  const countIn = (counted: Ref.Ref<ReadBudgetWindow>) =>
    Effect.flatMap(currentMoment, (now) =>
      Ref.update(counted, (spent) => spendRead(spent, now))
    );

  return {
    spend: countIn(window),
    remaining: Effect.Do.pipe(
      Effect.bind("now", () => currentMoment),
      Effect.bind("refused", () => refusalRemaining),
      Effect.bind("spent", () => Ref.get(window)),
      Effect.map(({ now, refused, spent }) =>
        Option.isSome(refused) ? 0 : remainingReads(spent, now)
      )
    ),
    // The server never refuses for longer than its own window.
    refuseFor: (delay: Duration.Duration) =>
      Effect.flatMap(currentMoment, (receivedAt) =>
        Ref.set(
          refusal,
          Option.some({
            receivedAt,
            delay: Duration.min(delay, accountReadAllowance.window),
          })
        )
      ),
    refusalRemaining,
    spendDoorCode: countIn(doorCodeSpends),
    allowsAutomaticDoorCode: Effect.Do.pipe(
      Effect.bind("now", () => currentMoment),
      Effect.bind("spent", () => Ref.get(doorCodeSpends)),
      Effect.map(({ now, spent }) => allowsAutomaticDoorCodeRead(spent, now))
    ),
  };
});

/**
 * The signed-in account's advisory read count, and how long the server said
 * it refuses reads when it last did. Kept in memory only, so an app restart
 * asks the server again instead of waiting. The data runtime is built per
 * account, so each account starts with its own.
 */
export class AccountReadBudget extends Context.Service<
  AccountReadBudget,
  IAccountReadBudget
>()("AccountReadBudget") {
  static Default = Layer.effect(this, makeAccountReadBudget);
}
