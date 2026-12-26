import type { UnsettledPaymentProblem } from "../repositories/unsettled-provider-money";
import type { PaymentVerification } from "./payment-provider";

/** What only staff can settle about a payment the provider reports not paid. */
export const findUnsettledProblem = (
  verification: PaymentVerification
): UnsettledPaymentProblem | undefined => {
  if (!verification.mayHoldMoney || verification.moneyReturned === "fully") {
    return undefined;
  }
  if (verification.mismatches.length > 0) return "mismatch";
  if (verification.status !== "pending") return undefined;
  return verification.moneyReturned === "partly"
    ? "partly_refunded"
    : "not_captured";
};
