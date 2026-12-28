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

/** Keep the initial grace period, then let a fresh claim cool down for a
 * quarter hour. Cron selection retains its original claim timeout. */
export const paymentRetryDue = (
  updated: SQLWrapper,
  origin: SQLWrapper,
  graceMinutes: number
) => {
  const grace = sql`make_interval(mins => ${graceMinutes})`;
  return sql`${updated} + case when ${updated} >= ${origin} + ${grace}
    then interval '15 minutes' else ${grace} end`;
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
      when ${due} <= ${now}::timestamptz then ${now.add({ minutes: 15 })}::timestamptz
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
