import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { WithdrawableContractKind } from "@deskohub/workspace-domain/features/withdrawal/withdrawal-identifiers";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import { asc, eq } from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { contractWithdrawals } from "../../../db/schema";
import {
  readLimitSentinel,
  requireWithinReadLimit,
} from "../../../shared/backend/read-limit";

/** One withdrawal as its customer may read it. */
export type AccountWithdrawalRecord = {
  readonly contractKind: WithdrawableContractKind;
  readonly contractId: string;
  readonly contractLabel: string;
  readonly submittedAt: Temporal.Instant;
  readonly paidAmount: Money;
  readonly refundAmount: Money;
  readonly status: "processing" | "completed";
};

/**
 * The withdrawals the account submitted, oldest first; more than `limit`
 * fails with `ReadLimitExceededError`.
 */
export const listAccountWithdrawalRecords = Effect.fn(
  "listAccountWithdrawalRecords"
)(function* (input: {
  readonly accountId: CustomerAccountId;
  readonly limit: number;
}) {
  const { db } = yield* WorkspaceDatabase;
  const rows = yield* db
    .select({
      contractKind: contractWithdrawals.contractKind,
      contractId: contractWithdrawals.contractId,
      contractLabel: contractWithdrawals.contractLabel,
      submittedAt: contractWithdrawals.submittedAt,
      paidAmountValue: contractWithdrawals.paidAmountValue,
      refundAmountValue: contractWithdrawals.refundAmountValue,
      amountExponent: contractWithdrawals.amountExponent,
      currency: contractWithdrawals.currency,
      settledAt: contractWithdrawals.settledAt,
    })
    .from(contractWithdrawals)
    .where(eq(contractWithdrawals.customerAccountId, input.accountId))
    .orderBy(asc(contractWithdrawals.submittedAt), asc(contractWithdrawals.id))
    .limit(readLimitSentinel(input.limit));
  const within = yield* requireWithinReadLimit(rows, input.limit);
  return within.map(
    (row): AccountWithdrawalRecord => ({
      contractKind: row.contractKind,
      contractId: row.contractId,
      contractLabel: row.contractLabel,
      submittedAt: row.submittedAt,
      paidAmount: {
        value: row.paidAmountValue,
        exponent: row.amountExponent,
        currency: row.currency,
      },
      refundAmount: {
        value: row.refundAmountValue,
        exponent: row.amountExponent,
        currency: row.currency,
      },
      status: row.settledAt ? "completed" : "processing",
    })
  );
});
