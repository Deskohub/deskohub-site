import {
  AdministrationAccountEmail,
  AdministrationAccountId,
  type AdministrationAccountIdType,
  type AdministrationAdministratorType,
} from "@deskohub/workspace-admin-api";
import { Console, Effect } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import {
  commandGroup,
  defineDhwOperationBindings,
} from "../cli-operation-bindings";
import {
  confirmationFlag,
  confirmChange,
  reportCancellation,
  runAuthenticatedCommand,
} from "../command-runtime";

const administratorsListCommand = Command.make("list", {}, () =>
  runAuthenticatedCommand((api, accessToken, json) =>
    Effect.gen(function* () {
      const result = yield* api.listAdministrators(accessToken);
      if (json) {
        yield* Console.log(JSON.stringify(result));
        return;
      }
      yield* Console.log(`Administrators: ${result.administrators.length}`);
      for (const administrator of result.administrators) {
        yield* Console.log(
          [
            administrator.accountId,
            administrator.email,
            administrator.grantedAt,
            administrator.grantedByEmail ?? "Granted by the system",
          ].join("\t")
        );
      }
    })
  )
).pipe(
  Command.withDescription("List the accounts that hold the administrator role")
);

const administratorsGrantCommand = Command.make(
  "grant",
  {
    email: Flag.String("email").pipe(
      Flag.withSchema(AdministrationAccountEmail),
      Flag.withDescription(
        "Login email of the account to make an administrator"
      )
    ),
    yes: confirmationFlag,
  },
  ({ email, yes }) =>
    runAuthenticatedCommand((api, accessToken, json) =>
      Effect.gen(function* () {
        const confirmed = yield* confirmChange(
          "administrators.grantAdministrator",
          yes,
          json,
          `Grant the administrator role to ${email}? The account gets full access to the administration.`
        );
        if (!confirmed) {
          yield* reportCancellation(json);
          return;
        }

        const result = yield* api.grantAdministrator(accessToken, { email });
        yield* Console.log(
          json
            ? JSON.stringify(result)
            : {
                granted: `Granted the administrator role to ${result.email}.`,
                already_granted: `${result.email} is already an administrator.`,
              }[result.outcome]
        );
      })
    )
).pipe(
  Command.withDescription(
    "Grant the administrator role to the active account that signs in with an email"
  )
);

/**
 * Names the account for the revocation prompt: its email when it's a listed
 * administrator, otherwise its id alone.
 */
export const describeRevocationTarget = (
  accountId: AdministrationAccountIdType,
  administrators: ReadonlyArray<AdministrationAdministratorType>
) => {
  const administrator = administrators.find(
    (candidate) => candidate.accountId === accountId
  );
  return administrator
    ? `${administrator.email} (account ${accountId})`
    : `account ${accountId}`;
};

const administratorsRevokeCommand = Command.make(
  "revoke",
  {
    accountId: Argument.String("account-id").pipe(
      Argument.withSchema(AdministrationAccountId),
      Argument.withDescription(
        "Account id, as dhw administrators list shows it"
      )
    ),
    yes: confirmationFlag,
  },
  ({ accountId, yes }) =>
    runAuthenticatedCommand((api, accessToken, json) =>
      Effect.gen(function* () {
        if (!yes) {
          const { administrators } = yield* api.listAdministrators(accessToken);
          const confirmed = yield* confirmChange(
            "administrators.revokeAdministrator",
            yes,
            json,
            `Revoke the administrator role from ${describeRevocationTarget(accountId, administrators)}? Its access stops on its next request.`
          );
          if (!confirmed) {
            yield* reportCancellation(json);
            return;
          }
        }

        const result = yield* api.revokeAdministrator(accessToken, accountId);
        yield* Console.log(
          json
            ? JSON.stringify(result)
            : {
                revoked: `Revoked the administrator role from account ${accountId}.`,
                not_administrator: `Account ${accountId} isn't an administrator.`,
              }[result.outcome]
        );
      })
    )
).pipe(Command.withDescription("Revoke another account's administrator role"));

const administratorOperationBindings = defineDhwOperationBindings({
  "administrators.listAdministrators": administratorsListCommand,
  "administrators.grantAdministrator": administratorsGrantCommand,
  "administrators.revokeAdministrator": administratorsRevokeCommand,
});

export const administratorsCommand = commandGroup(
  "administrators",
  "Manage Workspace administrators",
  administratorOperationBindings
);
