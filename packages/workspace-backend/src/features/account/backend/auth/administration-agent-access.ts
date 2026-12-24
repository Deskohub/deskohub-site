import {
  administrationAgentScope,
  consentRequiredAgentScopes,
} from "@deskohub/workspace-domain/features/account/agent-scopes";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import {
  and,
  arrayContains,
  eq,
  notExists,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { Effect } from "effect";
import {
  WorkspaceDatabase,
  WorkspaceTransaction,
} from "../../../../db/database.service";
import {
  authOauthAccessToken,
  authOauthConsent,
  authOauthRefreshToken,
} from "../../../../db/schema/auth";

const administration = [administrationAgentScope];

/** The columns both OAuth token tables share. */
type TokenColumns = {
  readonly userId: AnyPgColumn;
  readonly clientId: AnyPgColumn;
  readonly scopes: AnyPgColumn;
  readonly consentId: AnyPgColumn;
};

/** The account's tokens that carry the administration scope. */
const carriesAdministration =
  (accountId: CustomerAccountId) => (columns: TokenColumns) =>
    and(
      eq(columns.userId, accountId),
      arrayContains(columns.scopes, administration)
    );

/** The token's consent, if it still has one, no longer names the scope. */
const outlivesScopeConsent = (columns: TokenColumns, scope: string) =>
  notExists(
    sql`(select 1 from ${authOauthConsent} where ${and(
      eq(authOauthConsent.id, columns.consentId),
      arrayContains(authOauthConsent.scopes, [scope])
    )})`
  );

/**
 * Deletes the access and refresh tokens `matching` selects. A refresh
 * token's access tokens go with it (ON DELETE CASCADE).
 */
const deleteTokens = Effect.fn("CustomerAgent.deleteTokens")(function* (
  matching: (columns: TokenColumns) => SQL | undefined
) {
  const { db } = yield* WorkspaceTransaction;
  return yield* Effect.all({
    refreshTokens: db
      .delete(authOauthRefreshToken)
      .where(matching(authOauthRefreshToken))
      .returning({ id: authOauthRefreshToken.id }),
    accessTokens: db
      .delete(authOauthAccessToken)
      .where(matching(authOauthAccessToken))
      .returning({ id: authOauthAccessToken.id }),
  });
});

/**
 * Takes the administration away from every AI agent of an account that
 * loses the administrator grant. Without this, a consent recorded while it
 * held the grant would keep approving new authorizations, and refresh
 * tokens keep the scopes they were issued with. So it deletes the consents
 * that include the scope (their tokens cascade) and any remaining tokens
 * that carry it; customer-only connections stay. An affected agent connects
 * again and asks for consent. Better Auth deletes a consent only for its own
 * signed-in customer, so this deletes the rows directly.
 *
 * Issuance is policy, not the boundary: a consent whose check passed just
 * before the grant was revoked can still be written after this runs, and
 * administration calls re-read the grant themselves.
 */
export const revokeAdministrationAgentAccess = Effect.fn(
  "CustomerAgent.revokeAdministrationAccess"
)(function* (accountId: CustomerAccountId) {
  const { db, transaction } = yield* WorkspaceDatabase;
  return yield* transaction(
    Effect.all({
      consents: db
        .delete(authOauthConsent)
        .where(
          and(
            eq(authOauthConsent.userId, accountId),
            arrayContains(authOauthConsent.scopes, administration)
          )
        )
        .returning({ id: authOauthConsent.id }),
      tokens: deleteTokens(carriesAdministration(accountId)),
    }).pipe(
      Effect.map(({ consents, tokens }) => ({
        ended:
          consents.length +
            tokens.refreshTokens.length +
            tokens.accessTokens.length >
          0,
      }))
    )
  );
});

/**
 * Deletes one agent's tokens that carry a protected scope although
 * their consent no longer names it. Better Auth rewrites a consent in place
 * when the account consents again for fewer scopes, but tokens keep the
 * scopes they were issued with. Reading the stored consent rather than the
 * request covers a consent step that ends before or after it records the
 * consent.
 */
export const revokeUnconsentedAgentTokens = Effect.fn(
  "CustomerAgent.revokeUnconsentedAgentTokens"
)(function* ({
  accountId,
  clientId,
}: {
  readonly accountId: CustomerAccountId;
  readonly clientId: string;
}) {
  const { transaction } = yield* WorkspaceDatabase;
  return yield* transaction(
    deleteTokens((columns) =>
      and(
        eq(columns.userId, accountId),
        eq(columns.clientId, clientId),
        or(
          ...consentRequiredAgentScopes.map((scope) =>
            and(
              arrayContains(columns.scopes, [scope]),
              outlivesScopeConsent(columns, scope)
            )
          )
        )
      )
    )
  );
});
