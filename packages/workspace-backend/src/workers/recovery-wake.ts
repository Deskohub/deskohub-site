import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Effect, Exit, Predicate } from "effect";
import type { RecoveryNeed } from "../db/recovery-need";
import { withoutRecoveryWake } from "../db/recovery-wake";
import {
  publishSuccessor,
  recoveryWake,
} from "../shared/backend/queue/recovery-wake";

/** Independent, idempotent sweeps with an uncapped deadline query. */
export interface RecoveryJob {
  readonly name: string;
  readonly run: Effect.Effect<unknown, unknown>;
  readonly nextNeed: (
    now: Temporal.Instant
  ) => Effect.Effect<RecoveryNeed, unknown>;
}

// One dispatch per queue. Run serially so the jobs' own concurrency and
// advisory lock sections share the eight connections as in a cron run.
// Seven sweeps at 165s, refunds at 280s, email automations at 90s and
// nine deadline reads at 20s total 1705s. Reserve the remaining 95s of
// the 1800s dispatch for cleanup and successor publication.
const runBudget = (name: string) => {
  if (name === "payment-refunds") return "280 seconds";
  if (name === "workspace-email-automations") return "90 seconds";
  return "165 seconds";
};
export const consumeRecoveryWake = (jobs: readonly RecoveryJob[]) =>
  recoveryWake.consume(
    Effect.fnUntraced(function* ({ generation, dueBucket }) {
      const runs = yield* Effect.forEach(jobs, ({ name, run }) =>
        Effect.exit(run.pipe(Effect.timeout(runBudget(name))))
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
