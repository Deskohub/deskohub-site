import type { WithdrawableContractKind } from "@deskohub/workspace-domain/features/withdrawal/withdrawal-identifiers";
import { Effect } from "effect";
import type { WorkspaceDatabaseClient } from "@/db/database.service";
import { contractWithdrawals } from "@/db/schema";
import type { CustomerAccountId } from "@/features/account/customer-account";
import { fixtureReservationAuthorId } from "./workspace-fixtures.test-utils";

/** Records a customer's fully refunded withdrawal that nothing settled yet. */
export const insertContractWithdrawal = (
  db: WorkspaceDatabaseClient,
  {
    kind = "reservation",
    contractId,
    accountId = fixtureReservationAuthorId,
    submittedAt = Temporal.Now.instant(),
  }: {
    readonly kind?: WithdrawableContractKind;
    readonly contractId: string;
    readonly accountId?: CustomerAccountId;
    readonly submittedAt?: Temporal.Instant;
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
      paidAmountValue: 35_000,
      refundAmountValue: 35_000,
      amountExponent: 2,
      currency: "CZK",
    })
    .pipe(Effect.asVoid);
