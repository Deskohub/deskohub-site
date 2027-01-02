import type { WithdrawableContractKind } from "@deskohub/workspace-domain/features/withdrawal/withdrawal-identifiers";
import { Effect } from "effect";
import type { WorkspaceDatabaseClient } from "@/db/database.service";
import { contractWithdrawals } from "@/db/schema";
import type { CustomerAccountId } from "@/features/account/customer-account";
import type { Money } from "@/shared/money/money";
import { fixtureReservationAuthorId } from "./workspace-fixtures.test-utils";

/** Records a customer's fully refunded withdrawal that nothing settled yet. */
export const insertContractWithdrawal = (
  db: WorkspaceDatabaseClient,
  {
    kind = "reservation",
    contractId,
    accountId = fixtureReservationAuthorId,
    submittedAt = Temporal.Now.instant(),
    amount = { value: 35_000, exponent: 2, currency: "CZK" },
  }: {
    readonly kind?: WithdrawableContractKind;
    readonly contractId: string;
    readonly accountId?: CustomerAccountId;
    readonly submittedAt?: Temporal.Instant;
    readonly amount?: Money;
  }
) =>
  db
    .insert(contractWithdrawals)
    .values({
      contractKind: kind,
      contractId,
      customerAccountId: accountId,
      locale: "en-US",
      contractLabel: "Synthetic contract",
      submittedAt,
      periodEndsAt: submittedAt.add({ hours: 24 * 14 }),
      paidAmountValue: amount.value,
      refundAmountValue: amount.value,
      amountExponent: amount.exponent,
      currency: amount.currency,
    })
    .pipe(Effect.asVoid);
