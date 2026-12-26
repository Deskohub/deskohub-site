import type { WithdrawableContractKind } from "@deskohub/workspace-domain/features/withdrawal/withdrawal-identifiers";
import { type AnyColumn, inArray, type SQL, sql } from "drizzle-orm";
import { contractWithdrawals } from "../../../db/schema";

/** The contract families whose contract is a pass order. */
export const passContractKinds = [
  "entry-pack",
  "unlimited-pass",
] as const satisfies readonly WithdrawableContractKind[];

/**
 * Whether the contract in `contractId`, of one of the families, has a recorded
 * withdrawal that owes the whole payment back, as SQL for a query over those
 * contracts. A partial refund means the service had started, so it never
 * counts.
 */
export const isWithdrawnInFull = (
  kinds: readonly WithdrawableContractKind[],
  contractId: AnyColumn | SQL
): SQL =>
  sql`exists (select 1 from ${contractWithdrawals} where ${inArray(contractWithdrawals.contractKind, [...kinds])} and ${contractWithdrawals.contractId} = ${contractId} and ${contractWithdrawals.refundUnit} is null)`;
