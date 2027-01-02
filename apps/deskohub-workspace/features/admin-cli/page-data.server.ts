import "server-only";

import { CliAuthenticationCode } from "@deskohub/workspace-admin-api";
import type {
  CliApprovalRequest,
  CliSessionAdministrationItem,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Schema } from "effect";
import { CurrentAdministrator } from "@/features/administrators/backend/current-administrator";
import { runAdministrationPage } from "@/features/administrators/server/administration-request.server";
import { getRequestLocale } from "@/features/i18n/server/request-locale";
import { withAdministrationTransport } from "@/shared/rpc/administration-transport.server";
import { CliAuthentication } from "./cli-authentication.service";

type CliAuthenticationCodeInput = FormDataEntryValue | null | undefined;

export type CliApprovalPageData = {
  /** The signed-in administrator's login email. */
  readonly administratorEmail: string;
  readonly request: CliApprovalRequest | null;
};

export type CliSessionsPageData = {
  /** The signed-in administrator's login email. */
  readonly administratorEmail: string;
  readonly sessions: ReadonlyArray<CliSessionAdministrationItem>;
};

export const loadCliAuthenticationApproval = async (
  code: CliAuthenticationCodeInput
): Promise<CliApprovalPageData | null> => {
  const locale = await getRequestLocale();
  return runAdministrationPage(
    "cli-authentication.inspect-approval",
    Effect.gen(function* () {
      const decoded = Schema.decodeUnknownOption(CliAuthenticationCode)(code);
      if (Option.isNone(decoded)) return null;
      // The code travels to the backend only in the request body.
      return yield* withAdministrationTransport(
        locale,
        Effect.gen(function* () {
          const administrator = yield* CurrentAdministrator;
          const authentication = yield* CliAuthentication;
          return {
            administratorEmail: administrator.email,
            request: yield* authentication.inspectApproval(decoded.value),
          };
        }).pipe(Effect.provide(CliAuthentication.Live)),
        (client) => client.describeCliApproval({ code: decoded.value })
      );
    }),
    Layer.empty,
    {
      locale,
      query: Effect.fnUntraced(function* (client) {
        const decoded = Schema.decodeUnknownOption(CliAuthenticationCode)(code);
        if (Option.isNone(decoded)) {
          // A malformed code never reaches describeApproval, yet the paired API
          // still checks the current session and administrator grant.
          return yield* client.listCliSessions().pipe(Effect.as(null));
        }
        // The code travels to the backend only in the request body.
        return yield* client.describeCliApproval({ code: decoded.value });
      }),
    }
  );
};

export const loadCliSessions = async (): Promise<CliSessionsPageData> => {
  const locale = await getRequestLocale();
  return runAdministrationPage(
    "cli-authentication.list-sessions",
    withAdministrationTransport(
      locale,
      Effect.gen(function* () {
        const administrator = yield* CurrentAdministrator;
        const authentication = yield* CliAuthentication;
        return {
          administratorEmail: administrator.email,
          sessions: yield* authentication.listSessions(administrator.accountId),
        };
      }).pipe(Effect.provide(CliAuthentication.Live)),
      (client) => client.listCliSessions()
    ),
    Layer.empty,
    {
      locale,
      query: (client) => client.listCliSessions(),
    }
  );
};
