import { count, type SQLWrapper, sql } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Effect } from "effect";

/** Milliseconds since epoch, or null when the net alone suffices. */
export interface RecoveryNeed {
  readonly due: number | null;
  readonly outstanding: number;
  readonly agedOut: number;
}

export const noRecoveryNeeded: RecoveryNeed = {
  due: null,
  outstanding: 0,
  agedOut: 0,
};

// Reserve a minute for ordinary sweep time and a minute for rounding to
// the next Cloud Tasks bucket within the 15-minute retry target.
export const recoveryRetryMinutes = 13;

/** Keep the initial grace period. Cron selection retains its claim timeout. */
export const paymentRetryDue = (
  updated: SQLWrapper,
  origin: SQLWrapper,
  graceMinutes: number
) => {
  const grace = sql`make_interval(mins => ${graceMinutes})`;
  return sql`${updated} + case when ${updated} >= ${origin} + ${grace}
    then make_interval(mins => ${recoveryRetryMinutes}) else ${grace} end`;
};

/**
 * Aggregate without a selection limit or locks. Normalize overdue rows BEFORE
 * taking the minimum so they never hide an earlier upcoming deadline. Age
 * payment work by its origin, never by a rotating claim or retry timestamp.
 */
export const recoveryNeed = (
  now: Temporal.Instant,
  due: SQLWrapper,
  since?: SQLWrapper
) => {
  const cutoff = now.subtract({ hours: 24 });
  const old = since
    ? sql`coalesce(${since} <= ${cutoff}::timestamptz, false)`
    : sql`false`;
  return {
    outstanding: count(),
    agedOut: sql<number>`count(*) filter (where ${old})`.mapWith(Number),
    due: sql<number | null>`ceil(extract(epoch from min(case
      when ${due} <= ${now}::timestamptz then ${now.add({ minutes: recoveryRetryMinutes })}::timestamptz
      else ${due} end) filter (where not (${old}))) * 1000)`.mapWith(Number),
  };
};

export const combineNeeds = (rows: readonly RecoveryNeed[]): RecoveryNeed =>
  rows.reduce<RecoveryNeed>(
    (total, row) => ({
      outstanding: total.outstanding + row.outstanding,
      agedOut: total.agedOut + row.agedOut,
      due:
        row.due === null ? total.due : Math.min(total.due ?? Infinity, row.due),
    }),
    noRecoveryNeeded
  );

export const readNeeds = (
  ...queries: readonly Effect.Effect<
    readonly RecoveryNeed[],
    EffectDrizzleQueryError
  >[]
) =>
  Effect.all(queries).pipe(Effect.map((groups) => combineNeeds(groups.flat())));
