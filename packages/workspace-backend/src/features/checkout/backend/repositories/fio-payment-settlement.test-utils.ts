import { and, desc, eq, isNull } from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceDatabase } from "../../../../db/database.service";
import { fioPaymentSettlements } from "../../../../db/schema";

/** An account's latest recorded transfers, newest first. */
export const listFioSettlementsForAccount = ({
  accountKey,
  unlinkedOnly = false,
}: {
  readonly accountKey: string;
  readonly unlinkedOnly?: boolean;
}) =>
  Effect.flatMap(WorkspaceDatabase, ({ db }) =>
    db
      .select()
      .from(fioPaymentSettlements)
      .where(
        and(
          eq(fioPaymentSettlements.accountKey, accountKey),
          unlinkedOnly
            ? and(
                isNull(fioPaymentSettlements.orderId),
                eq(fioPaymentSettlements.disposition, "discrepancy")
              )
            : undefined
        )
      )
      .orderBy(desc(fioPaymentSettlements.id))
      .limit(100)
  );
