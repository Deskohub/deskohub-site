import { Context, Effect, Option } from "effect";

/**
 * How an administration request ended. It describes the request, not
 * whether state changed: a request that failed or was interrupted may still
 * have changed something before it ended.
 *
 * - `started`: still running, or it ended without a recorded outcome.
 * - `succeeded`: the operation returned its result.
 * - `replayed`: the administration mutation ledger returned the stored
 *   result of an earlier request with the same request ID.
 * - `failed`: the operation failed with a declared error.
 * - `defect` and `interrupted`: it died or was interrupted.
 */
export const administrationActionOutcomes = [
  "started",
  "succeeded",
  "replayed",
  "failed",
  "defect",
  "interrupted",
] as const;
export type AdministrationActionOutcome =
  (typeof administrationActionOutcomes)[number];

/**
 * The administration action the current request records. The code that runs
 * the change reports through it what the request alone doesn't show.
 */
export class CurrentAdministrationAction extends Context.Service<
  CurrentAdministrationAction,
  {
    readonly id: string;
    /** The mutation ledger answered with an earlier request's result. */
    readonly markReplayed: Effect.Effect<void>;
    /** See {@link nameChangedRecord}. */
    readonly nameRecord: (recordId: string) => Effect.Effect<void>;
    /** See {@link reportAnsweredFailure}. */
    readonly reportFailure: (failure: string) => Effect.Effect<void>;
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
 * Reports that the current administration action failed although its answer
 * carries the failure as data, so its record doesn't read as a success.
 * `failure` is a fixed error tag or outcome, never a message. Does nothing
 * outside a recorded action.
 */
export const reportAnsweredFailure = (failure: string) =>
  onCurrentAction((action) => action.reportFailure(failure));
