import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { customerAccounts } from "../../../db/schema";
import { authUser } from "../../../db/schema/auth";

/**
 * Creates the account's durable record when it has none. It is idempotent and
 * correct on its own, so it needs no transaction; inside one it joins it. A
 * deleted account's tombstone stays a tombstone.
 */
export const ensureCustomerAccount = (accountId: CustomerAccountId) =>
  Effect.flatMap(WorkspaceDatabase, ({ db }) =>
    db
      .insert(customerAccounts)
      .values({ id: accountId })
      .onConflictDoNothing()
      .pipe(Effect.asVoid)
  );

/** Moves a new account's creation instant to its login's; see `LoginLifecycleRecords`. */
export const dateAccountFromLogin = (accountId: CustomerAccountId) =>
  Effect.flatMap(WorkspaceDatabase, ({ db }) =>
    db
      .update(customerAccounts)
      .set({ createdAt: sql`${authUser.createdAt}` })
      .from(authUser)
      .where(
        and(
          eq(customerAccounts.id, accountId),
          eq(authUser.id, customerAccounts.id),
          eq(customerAccounts.legacy, false)
        )
      )
      .pipe(Effect.asVoid)
  );
