import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Effect, Exit, Predicate } from "effect";
import type { RecoveryNeed } from "../db/recovery-need";
import { withoutRecoveryWake } from "../db/recovery-wake";
import {
  publishSuccessor,
  recoveryWake,
} from "../shared/backend/queue/recovery-wake";

/** Independent, idempotent sweeps with a read-only, uncapped deadline query. */
export interface RecoveryJob {
  readonly name: string;
  readonly run: Effect.Effect<unknown, unknown>;
  readonly nextNeed: (
    now: Temporal.Instant
  ) => Effect.Effect<RecoveryNeed, unknown>;
}

// One dispatch per queue. Run serially so the jobs' own concurrency and
// advisory lock sections share the eight connections as in a cron run.
// Seven 165s budgets plus the refund batch's 280s and eight 20s reads
// leave over three minutes for cleanup and publication within 1800s.
export const consumeRecoveryWake = (jobs: readonly RecoveryJob[]) =>
  recoveryWake.consume(
    Effect.fnUntraced(function* ({ generation, dueBucket }) {
      const runs = yield* Effect.forEach(jobs, ({ name, run }) =>
        Effect.exit(
          run.pipe(
            Effect.timeout(
              name === "payment-refunds" ? "280 seconds" : "165 seconds"
            )
          )
        )
      );
      // A late job may create work for an earlier one. Read every deadline
      // *after* the last sweep, including for failed and timed-out jobs.
      const now = yield* currentInstant;
      const needs = yield* Effect.forEach(
        jobs,
        Effect.fnUntraced(function* ({ name, nextNeed }: RecoveryJob) {
          const result = yield* Effect.exit(
            Effect.suspend(() => nextNeed(now)).pipe(
              Effect.timeout("20 seconds")
            )
          );
          if (Exit.isFailure(result)) return { name, failed: true, due: null };
          const { outstanding, agedOut, due } = result.value;
          if (agedOut > 0)
            yield* Effect.logError(
              "Recovery left to scheduled reconciliation",
              { job: name, count: agedOut }
            );
          return { name, outstanding, agedOut, due, failed: false };
        })
      );
      const earliest = needs
        .filter(({ due }) => due !== null)
        .sort((a, b) => (a.due ?? Infinity) - (b.due ?? Infinity))[0];
      const next = yield* Effect.exit(
        Effect.gen(function* () {
          if (earliest?.due == null) return null;
          return yield* publishSuccessor(earliest.due, generation);
        })
      );
      yield* Effect.logInfo("Recovery wake completed", {
        generation,
        dueBucket,
        jobs: needs.map((need, index) => {
          const run = runs[index];
          if (!run || Exit.isFailure(run)) return { ...need, runFailed: true };
          const counts = Predicate.isObject(run.value)
            ? Object.fromEntries(
                Object.entries(run.value).filter(([, value]) =>
                  Predicate.isNumber(value)
                )
              )
            : {};
          return { ...need, runFailed: false, counts };
        }),
        requestedBy: earliest?.name ?? null,
        next: Exit.isSuccess(next) ? next.value : null,
        publicationFailed: Exit.isFailure(next),
      });
      yield* next;
      if (needs.some(({ failed }) => failed))
        return yield* Effect.fail("Recovery deadline unavailable");
    }, withoutRecoveryWake)
  );
