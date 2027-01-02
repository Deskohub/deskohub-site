import "server-only";

import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import {
  type AdministratorRosterEntry,
  BackendUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect, Predicate } from "effect";
import type { CustomerAccountId } from "@/features/account/customer-account";
import { withAdministrationTransport } from "@/shared/rpc/administration-transport.server";
import type { WorkspaceRpcClient } from "@/shared/rpc/workspace-rpc-client.server";
import type { AccountRoleGrant } from "./account-role-grants.service";
import {
  AdministratorAccountNotFoundError,
  AdministratorReviewAccountError,
  AdministratorRoster,
  AdministratorSelfRevocationError,
} from "./administrator-roster.service";
import { CurrentAdministrator } from "./current-administrator";

type RosterEntry = typeof AdministratorRosterEntry.Type;

type InstalledAdministratorRoster = {
  readonly actorAccountId: CustomerAccountId;
  readonly grants: ReadonlyArray<AccountRoleGrant>;
};

const toAccountRoleGrant = (entry: RosterEntry): AccountRoleGrant => ({
  accountId: entry.accountId,
  email: entry.email,
  grantedBy:
    entry.grantedBy === null
      ? null
      : {
          accountId: entry.grantedBy.accountId,
          email: entry.grantedBy.email,
        },
  grantedAt: Temporal.Instant.from(entry.grantedAt),
});

const protocolFailure = () =>
  Effect.fail(new BackendUnavailable({ reason: "protocol" }));

/**
 * Resolves the acting administrator's account ID from an authenticated roster
 * reply. Fails closed unless every row carries a boolean `isCurrentAccount`
 * marker, account IDs are unique, and exactly one row is marked current.
 */
const resolveActorAccountId = (
  entries: ReadonlyArray<RosterEntry>
): Effect.Effect<CustomerAccountId, BackendUnavailable> => {
  if (!Array.isArray(entries)) {
    return protocolFailure();
  }
  const seenAccountIds = new Set<CustomerAccountId>();
  let actorAccountId: CustomerAccountId | undefined;

  for (const entry of entries) {
    if (
      !Predicate.isObject(entry) ||
      !Object.hasOwn(entry, "isCurrentAccount") ||
      !Predicate.isBoolean(entry.isCurrentAccount)
    ) {
      return protocolFailure();
    }
    if (seenAccountIds.has(entry.accountId)) {
      return protocolFailure();
    }
    seenAccountIds.add(entry.accountId);
    if (entry.isCurrentAccount) {
      if (actorAccountId !== undefined) {
        return protocolFailure();
      }
      actorAccountId = entry.accountId;
    }
  }

  return actorAccountId === undefined
    ? protocolFailure()
    : Effect.succeed(actorAccountId);
};

/**
 * Reads the administrator roster and acting account ID through an
 * authenticated Workspace RPC client for an installed page load.
 */
export const listInstalledAdministrators = (
  client: Pick<WorkspaceRpcClient, "listAdministrators">
) =>
  client.listAdministrators().pipe(
    Effect.flatMap((entries) =>
      Effect.map(
        resolveActorAccountId(entries),
        (actorAccountId): InstalledAdministratorRoster => ({
          actorAccountId,
          grants: entries.map(toAccountRoleGrant),
        })
      )
    )
  );

/**
 * Grants the administrator role through an authenticated Workspace RPC client.
 * Remote refusals come back as the roster's own errors, so action failure copy
 * reads ordinary and installed runs alike.
 */
export const grantAdministratorRemotely = (
  client: Pick<WorkspaceRpcClient, "grantAdministrator">,
  email: string
) =>
  client.grantAdministrator({ email }).pipe(
    Effect.map(({ result }) => result),
    Effect.catchTags({
      AdministratorAccountNotFound: () =>
        Effect.fail(
          new AdministratorAccountNotFoundError({
            message: "No active account signs in with this email.",
          })
        ),
      AdministratorReviewAccount: () =>
        Effect.fail(
          new AdministratorReviewAccountError({
            message: "A review account can't hold the administrator role.",
          })
        ),
    })
  );

/**
 * Revokes another account's administrator role through an authenticated
 * Workspace RPC client.
 */
export const revokeAdministratorRemotely = (
  client: Pick<WorkspaceRpcClient, "revokeAdministrator">,
  accountId: CustomerAccountId
) =>
  client.revokeAdministrator({ accountId }).pipe(
    Effect.map(({ result }) => result),
    Effect.catchTag("AdministratorSelfRevocation", () =>
      Effect.fail(
        new AdministratorSelfRevocationError({
          message: "Administrators can't revoke their own grant.",
        })
      )
    )
  );

/** Who holds the administrator role, read where the transport places it. */
export const listAdministrators = (locale: SupportedLocale) =>
  withAdministrationTransport(
    locale,
    Effect.flatMap(AdministratorRoster, (roster) => roster.list),
    (client) =>
      client
        .listAdministrators()
        .pipe(Effect.map((entries) => entries.map(toAccountRoleGrant)))
  );

/**
 * Grants the role as the acting administrator. Remote refusals come back as
 * the roster's own errors, so the action's failure copy reads them alike.
 */
export const grantAdministrator = (locale: SupportedLocale, email: string) =>
  withAdministrationTransport(
    locale,
    Effect.gen(function* () {
      const actor = yield* CurrentAdministrator;
      const roster = yield* AdministratorRoster;
      return yield* roster.grant({ email, actor });
    }),
    (client) => grantAdministratorRemotely(client, email)
  );

/** Revokes another account's role as the acting administrator. */
export const revokeAdministrator = (
  locale: SupportedLocale,
  accountId: CustomerAccountId
) =>
  withAdministrationTransport(
    locale,
    Effect.gen(function* () {
      const actor = yield* CurrentAdministrator;
      const roster = yield* AdministratorRoster;
      return yield* roster.revoke({ accountId, actor });
    }),
    (client) => revokeAdministratorRemotely(client, accountId)
  );
