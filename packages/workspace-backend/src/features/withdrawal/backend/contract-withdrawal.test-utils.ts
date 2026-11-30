import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { withdrawalIdSchema } from "@deskohub/workspace-domain/features/withdrawal/withdrawal-identifiers";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import type { ContractWithdrawal } from "./withdrawal.repository";

const synthetic: Money = { value: 35_000, exponent: 2, currency: "CZK" };
const noRetry = { attempts: 0, failureCode: null, retryAt: null };

/**
 * A recorded, fully refunded withdrawal of a reservation that no settlement
 * step has run for yet, with `overrides` applied.
 */
export const contractWithdrawalFixture = (
  overrides: Partial<ContractWithdrawal> = {}
): ContractWithdrawal => {
  const submittedAt = Temporal.Instant.from("2027-01-10T08:00:00Z");
  return {
    id: withdrawalIdSchema.make("withdrawal-1"),
    contract: { kind: "reservation", id: "reservation-1" },
    accountId: customerAccountIdSchema.make("account-1"),
    locale: "en-US",
    contractLabel: "Synthetic reservation",
    statementName: null,
    submittedAt,
    periodEndsAt: submittedAt.add({ hours: 14 * 24 }),
    paidAmount: synthetic,
    refundAmount: synthetic,
    refundBasis: { kind: "full" },
    receiptSentAt: null,
    operatorNotifiedAt: null,
    contractCancelledAt: null,
    settledAt: null,
    settlementClaimedAt: null,
    stepRetries: {
      receipt: noRetry,
      operator_notice: noRetry,
      contract_cancellation: noRetry,
    },
    ...overrides,
  };
};
