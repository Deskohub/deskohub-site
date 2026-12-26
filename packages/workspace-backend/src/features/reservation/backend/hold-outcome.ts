import type { ReservationHoldOutcome } from "../../../db/schema";

/**
 * The code stored beside each outcome, for people reading the record. Nothing
 * may decide by it, so it stays inside this module.
 */
const failureCodes = {
  unconfirmed: "dotypos_create_unconfirmed",
  replaced: "dotypos_create_unconfirmed_replaced",
  left_for_staff: "dotypos_create_unconfirmed_staff",
  entry_pack_unavailable: "entry_pack_unavailable",
  creation_expired: "team_table_creation_expired",
  cancellation_owed: "entry_pack_attach_failed_cancel_failed",
  payment_abandoned: "payment_abandoned_after_provider_cutoff",
  payment_unconfirmed: "payment_outcome_unconfirmed_before_cleanup",
  ambiguous: "ambiguous_pass_day_hold",
  rejected: "rejected_pass_day_hold",
  given_away: "given_away_pass_day",
} as const satisfies Record<ReservationHoldOutcome, string>;

/** The columns that record a failure later decisions depend on. */
export const holdOutcomeColumns = <Outcome extends ReservationHoldOutcome>(
  holdOutcome: Outcome
) => ({ holdOutcome, failureCode: failureCodes[holdOutcome] });

/**
 * The columns that record a draft the customer has booked past. Dotypos never
 * held anything for it, unlike a `replaced` creation it didn't answer.
 */
export const replacedDraftColumns = {
  holdOutcome: "replaced",
  failureCode: "draft_without_hold_replaced",
} as const satisfies {
  holdOutcome: ReservationHoldOutcome;
  failureCode: string;
};

/**
 * The columns that record a failure nothing depends on, or with null that
 * there is none. Either ends the outcome recorded before.
 */
export const explainedFailureColumns = <Code extends string | null>(
  failureCode: Code
) => ({
  holdOutcome: null,
  failureCode,
});
