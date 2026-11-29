import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { cliAuthenticationRequests, cliSessions } from "../../../db/schema";

/**
 * Ends every CLI credential the account approved: withdraws the grant tokens
 * of its approved, unexchanged requests and revokes its sessions. Run it
 * with the grant removal, so a later re-grant can't revive either.
 */
export const revokeAdministrationCliAccess = Effect.fn(
  "revokeAdministrationCliAccess"
)(function* (accountId: CustomerAccountId) {
  const { db } = yield* WorkspaceDatabase;
  // Tokens first: an exchange consuming one either commits before the
  // session sweep below reads its session, or finds the token gone.
  yield* db
    .update(cliAuthenticationRequests)
    .set({ grantToken: null })
    .where(
      and(
        eq(cliAuthenticationRequests.approvedByAccountId, accountId),
        isNull(cliAuthenticationRequests.consumedAt),
        isNotNull(cliAuthenticationRequests.grantToken)
      )
    );
  const now = yield* currentInstant;
  yield* db
    .update(cliSessions)
    .set({ revokedAt: now })
    .where(
      and(
        eq(cliSessions.approvedByAccountId, accountId),
        isNull(cliSessions.revokedAt)
      )
    );
});
