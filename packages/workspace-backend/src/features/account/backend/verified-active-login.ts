import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { and, eq, exists, isNull, type SQLWrapper } from "drizzle-orm";
import type { WorkspaceDatabaseClient } from "../../../db/database.service";
import { authUser } from "../../../db/schema/auth";
import { customerAccounts } from "../../../db/schema/customer-accounts";
/** Keeps a verified active login check in the statement that uses it. */
export const hasVerifiedActiveLogin = (
  db: WorkspaceDatabaseClient,
  accountId: CustomerAccountId | SQLWrapper
) =>
  exists(
    db
      .select({ id: authUser.id })
      .from(authUser)
      .innerJoin(customerAccounts, eq(customerAccounts.id, authUser.id))
      .where(
        and(
          eq(customerAccounts.id, accountId),
          eq(authUser.emailVerified, true),
          isNull(authUser.deletionRequestedAt),
          isNull(customerAccounts.deletedAt)
        )
      )
  );
