import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { Effect } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { customerAccounts } from "../../../db/schema";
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
