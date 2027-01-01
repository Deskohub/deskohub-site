import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Effect, Layer } from "effect";
import type { AuthoritySession } from "../../features/account/auth/customer-account-session";
import {
  RequireAdministratorLive,
  WorkspaceSessionAuthority,
} from "../../features/account/auth/rpc-session";
import { AdministrationAccessRpcHandlers } from "../../features/administrators/administration-access-rpc-handlers";
import { AccountRoleGrants } from "../../features/administrators/backend/account-role-grants.service";
import { ReviewAccounts } from "../../features/review-accounts/backend/review-accounts.repository";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import { inMemoryAdministrationActionLog } from "./administration-action-log-fixtures";

type GrantLookup = Parameters<AccountRoleGrants["Service"]["has"]>[0];
export interface AdministratorSessionOptions {
  readonly getSession: (headers: Headers) => Promise<AuthoritySession>;
  readonly hasGrant?: (
    lookup: GrantLookup
  ) => Effect.Effect<boolean, EffectDrizzleQueryError>;
  readonly isReviewAccount?: () => Effect.Effect<
    boolean,
    EffectDrizzleQueryError
  >;
}

/** Run the ordinary RPC guards against the host's session, review account and grants. */
export const recordAdministratorAccess = (
  options: AdministratorSessionOptions
) => {
  const forwardedCookies: Array<string | null> = [];
  const grantLookups: GrantLookup[] = [];
  const sessionQueries: Parameters<
    WorkspaceSessionAuthority["Service"]["getSession"]
  >[0]["query"][] = [];
  const actionLog = inMemoryAdministrationActionLog();
  const grants = Layer.mock(AccountRoleGrants)({
    has: (key) => {
      grantLookups.push(key);
      return options.hasGrant?.(key) ?? Effect.succeed(true);
    },
  });
  const layer = Layer.merge(RequireAdministratorLive, CallerContextLive).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(WorkspaceSessionAuthority, {
          getSession: ({ headers, query }) => {
            forwardedCookies.push(headers.get("cookie"));
            sessionQueries.push(query);
            return options.getSession(headers);
          },
        }),
        Layer.mock(ReviewAccounts)({
          isReviewAccount: () =>
            options.isReviewAccount?.() ?? Effect.succeed(false),
        }),
        grants,
        actionLog.layer
      )
    )
  );
  const currentAccess = AdministrationAccessRpcHandlers.pipe(
    Layer.provide(grants)
  );
  return {
    layer,
    currentAccess,
    forwardedCookies,
    grantLookups,
    sessionQueries,
    actionLog,
  };
};
