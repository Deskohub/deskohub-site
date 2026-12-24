import { Context, Effect, Option } from "effect";

/**
 * How an administration request ended. It describes the request, not
 * whether state changed: a request that failed or was interrupted may still
 * have changed something before it ended.
 *
 * - `started`: still running, or it ended without a known outcome.
 * - `succeeded`: the operation made the change.
 * - `pending`: the change is stored and was still being made when the request
 *   ended, so it may yet be made or fail. This row stays `pending`: look at
 *   the changed record for the result.
 * - `replayed`: the request changed nothing: an earlier request with the same
 *   request ID already asked for the change, or the record was already as
 *   asked.
 * - `failed`: the operation failed with a declared error, or its answer says
 *   that it failed.
 * - `defect` and `interrupted`: it died or was interrupted.
 */
export const administrationActionOutcomes = [
  "started",
  "succeeded",
  "pending",
  "replayed",
  "failed",
  "defect",
  "interrupted",
] as const;
export type AdministrationActionOutcome =
  (typeof administrationActionOutcomes)[number];

/**
 * What a change did. A change made of several steps has one main step, the
 * one staff asked for, and its verdict follows that step: `changed` once this
 * request completed it, even if a later step, such as an email, failed and is
 * still owed; `pending` while the server still works on it; `failed` when it
 * was refused or given up, even if an earlier step stands. When the main step was already complete, the later step this
 * request picks up takes its place, and with none owed nothing changed.
 *
 * - `changed`: it made the change;
 * - `unchanged`: it had nothing to do, as what it asked for already held;
 * - `pending`: it stored the change, which isn't finished yet, also when the
 *   request then fails but the server still makes the change. Don't predict
 *   how it ends, even when it is already being undone;
 * - `changed-then-failed`: it made the change, and the error it fails with is
 *   about a later step. Report it only once the change can't be undone;
 * - `failed`: the change wasn't made. The value is a fixed error tag or
 *   outcome, never a message.
 */
export type AdministrationVerdict =
  | "changed"
  | "unchanged"
  | "pending"
  | "changed-then-failed"
  | { readonly failed: string };

/**
 * The administration action the current request records. The code that runs
 * the change reports through it what the request alone doesn't show.
 */
export class CurrentAdministrationAction extends Context.Service<
  CurrentAdministrationAction,
  {
    readonly id: string;
    /** See {@link reportReplayedAnswer}. */
    readonly markReplayed: Effect.Effect<void>;
    /** See {@link nameChangedRecord}. */
    readonly nameRecord: (recordId: string) => Effect.Effect<void>;
    /** See {@link reportVerdict}. */
    readonly reportVerdict: (
      verdict: AdministrationVerdict
    ) => Effect.Effect<void>;
  }
>()("@deskohub-workspace/admin-cli/CurrentAdministrationAction") {}

const onCurrentAction = (
  report: (
    action: CurrentAdministrationAction["Service"]
  ) => Effect.Effect<void>
) =>
  Effect.flatMap(
    Effect.serviceOption(CurrentAdministrationAction),
    Option.match({ onNone: () => Effect.void, onSome: report })
  );

/**
 * Names the record the current administration action changes, for a change
 * whose request can't: a record it creates, or an account found by email.
 * Give the record's ID only, never a code, an email address or a name. Does
 * nothing outside a recorded action.
 */
export const nameChangedRecord = (recordId: string) =>
  onCurrentAction((action) => action.nameRecord(recordId));

/**
 * Reports what the current administration action did, for an answer that
 * doesn't show it to its record by failing. The last report counts, so a
 * change that runs another change reports after it. Does nothing outside a
 * recorded action.
 */
export const reportVerdict = (verdict: AdministrationVerdict) =>
  onCurrentAction((action) => action.reportVerdict(verdict));

/**
 * {@link reportVerdict} for an answer that is one of a set of outcomes.
 * `verdicts` needs an entry for each, so a new outcome doesn't compile until
 * it says what it means.
 */
export const reportAnswer = <Answer extends string>(
  answer: Answer,
  verdicts: { readonly [Outcome in NoInfer<Answer>]: AdministrationVerdict }
) => reportVerdict(verdicts[answer]);

/** {@link reportVerdict} for an answer that says whether it changed anything. */
export const reportChanged = (changed: boolean) =>
  reportVerdict(changed ? "changed" : "unchanged");

/**
 * Reports that the current administration action failed although its answer
 * carries the failure as data, so its record doesn't read as a success.
 */
export const reportAnsweredFailure = (failure: string) =>
  reportVerdict({ failed: failure });

/**
 * Reports that an earlier request with the same request ID made this change,
 * and this one answers with its result. Unless the answer is a failure, the
 * record says `replayed`, whatever else the change reports.
 */
export const reportReplayedAnswer = onCurrentAction(
  (action) => action.markReplayed
);
