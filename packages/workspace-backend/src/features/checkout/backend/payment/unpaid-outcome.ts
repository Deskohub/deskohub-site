import type { PaymentAttemptUnpaidOutcome } from "../../../../db/schema";

/**
 * The code stored beside each outcome, for people reading the record. Nothing
 * may decide by it, so it stays inside this module.
 */
const failureCodes = {
  request_not_sent: "nexi_hpp_request_not_sent",
  fallback_eligible: "workspace_e2e_nexi_fallback_eligible",
  bank_step_unfinished: "payment_unfinished_at_bank_step",
  abandoned: "payment_abandoned_after_provider_cutoff",
} as const satisfies Record<PaymentAttemptUnpaidOutcome, string>;

/** The columns that record an unpaid ending later decisions depend on. */
export const unpaidOutcomeColumns = <
  Outcome extends PaymentAttemptUnpaidOutcome,
>(
  unpaidOutcome: Outcome
) => ({ unpaidOutcome, failureCode: failureCodes[unpaidOutcome] });

/**
 * The columns that record an ending nothing depends on, or with null that the
 * attempt didn't end unpaid. Either ends the outcome recorded before.
 */
export const explainedEndingColumns = <Code extends string | null>(
  failureCode: Code
) => ({ unpaidOutcome: null, failureCode });
