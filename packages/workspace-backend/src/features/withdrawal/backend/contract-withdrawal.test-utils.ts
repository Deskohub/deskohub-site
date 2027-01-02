import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { withdrawalIdSchema } from "@deskohub/workspace-domain/features/withdrawal/withdrawal-identifiers";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import type { ContractWithdrawalRow } from "../../../db/schema";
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

/** The ledger row of such a withdrawal, with `overrides` applied. */
export const contractWithdrawalRowFixture = (
  overrides: Partial<ContractWithdrawalRow> = {}
): ContractWithdrawalRow => {
  const submittedAt =
    overrides.submittedAt ?? Temporal.Instant.from("2027-01-10T08:00:00Z");
  return {
    id: withdrawalIdSchema.make("0c6f7c38-55bb-4a6e-9d2e-0b8f3b5e7a12"),
    contractKind: "reservation",
    contractId: "synthetic-reservation",
    customerAccountId: customerAccountIdSchema.make("account-1"),
    locale: "en-US",
    contractLabel: "Open Space · Synthetic",
    statementName: null,
    submittedAt,
    periodEndsAt: submittedAt.add({ hours: 14 * 24 }),
    paidAmountValue: 120_000,
    refundAmountValue: 120_000,
    amountExponent: 2,
    currency: "CZK",
    refundUnit: null,
    refundUnstartedUnits: null,
    refundTotalUnits: null,
    receiptSentAt: null,
    operatorNotifiedAt: null,
    contractCancelledAt: null,
    settledAt: null,
    settlementClaimedAt: null,
    nextSettlementAt: submittedAt,
    receiptAttempts: 0,
    receiptFailureCode: null,
    receiptRetryAt: null,
    operatorNoticeAttempts: 0,
    operatorNoticeFailureCode: null,
    operatorNoticeRetryAt: null,
    cancellationAttempts: 0,
    cancellationFailureCode: null,
    cancellationRetryAt: null,
    createdAt: submittedAt,
    updatedAt: submittedAt,
    ...overrides,
  };
};
