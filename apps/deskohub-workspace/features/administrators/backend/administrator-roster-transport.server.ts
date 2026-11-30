import "server-only";

import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import { Effect } from "effect";
import type { CustomerAccountId } from "@/features/account/customer-account";
import { withAdministrationTransport } from "@/shared/rpc/administration-transport.server";
import type { AccountRoleGrant } from "./account-role-grants.service";
import {
  AdministratorAccountNotFoundError,
  AdministratorReviewAccountError,
  AdministratorRoster,
  AdministratorSelfRevocationError,
} from "./administrator-roster.service";
import { CurrentAdministrator } from "./current-administrator";

/** Who holds the administrator role, read where the transport places it. */
export const listAdministrators = (locale: SupportedLocale) =>
  withAdministrationTransport(
    locale,
    Effect.flatMap(AdministratorRoster, (roster) => roster.list),
    (client) =>
      client.listAdministrators().pipe(
        Effect.map((entries) =>
          entries.map(
            (entry): AccountRoleGrant => ({
              ...entry,
              grantedAt: Temporal.Instant.from(entry.grantedAt),
            })
          )
        )
      )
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
    (client) =>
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
      )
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
    (client) =>
      client.revokeAdministrator({ accountId }).pipe(
        Effect.map(({ result }) => result),
        Effect.catchTag("AdministratorSelfRevocation", () =>
          Effect.fail(
            new AdministratorSelfRevocationError({
              message: "Administrators can't revoke their own grant.",
            })
          )
        )
      )
  );
