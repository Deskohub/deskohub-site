import { CurrentAdministrationCaller } from "@deskohub/workspace-admin-api";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import {
  AdministratorAccountNotFound,
  AdministratorReviewAccount,
  AdministratorRosterRpcs,
  AdministratorRosterUnavailable,
  AdministratorSelfRevocation,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { answerUnavailable } from "../../shared/answer-unavailable";
import {
  type AccountRoleGrant,
  AccountRoleGrants,
} from "./backend/account-role-grants.service";
import { AdministratorRoster } from "./backend/administrator-roster.service";

/** The administrator the gate admitted, never one the payload names. */
const actingAdministrator = Effect.map(
  CurrentAdministrationCaller,
  ({ actor }) => ({
    accountId: customerAccountIdSchema.make(actor.accountId),
    email: actor.email,
  })
);

/** Storage failures and defects read as the roster being unavailable. */
const orUnavailable = answerUnavailable(
  () => new AdministratorRosterUnavailable()
);

const toRosterEntry = (grant: AccountRoleGrant) => ({
  accountId: grant.accountId,
  email: grant.email,
  grantedBy: grant.grantedBy,
  grantedAt: grant.grantedAt.toString(),
});

/** The roster handlers over whichever roster the caller provides. */
export const AdministratorRosterRpcHandlersOver =
  AdministratorRosterRpcs.toLayer(
    AdministratorRosterRpcs.of({
      "AdminAccess.listAdministrators": () =>
        Effect.flatMap(AdministratorRoster, (roster) => roster.list).pipe(
          Effect.map((grants) => grants.map(toRosterEntry)),
          orUnavailable
        ),
      "AdminAccess.grantAdministrator": Effect.fn(
        "AdminAccess.grantAdministrator"
      )(
        function* ({ email }) {
          const actor = yield* actingAdministrator;
          const roster = yield* AdministratorRoster;
          const result = yield* roster.grant({ email, actor });
          return { result, invalidated: [] };
        },
        answerUnavailable(
          () => new AdministratorRosterUnavailable(),
          (failure) => {
            switch (failure._tag) {
              case "AdministratorAccountNotFoundError":
                return new AdministratorAccountNotFound();
              case "AdministratorReviewAccountError":
                return new AdministratorReviewAccount();
              default:
                return undefined;
            }
          }
        )
      ),
      "AdminAccess.revokeAdministrator": Effect.fn(
        "AdminAccess.revokeAdministrator"
      )(
        function* ({ accountId }) {
          const actor = yield* actingAdministrator;
          const roster = yield* AdministratorRoster;
          const { changed } = yield* roster.revoke({ accountId, actor });
          return { result: { changed }, invalidated: [] };
        },
        answerUnavailable(
          () => new AdministratorRosterUnavailable(),
          (failure) =>
            failure._tag === "AdministratorSelfRevocationError"
              ? new AdministratorSelfRevocation()
              : undefined
        )
      ),
    })
  );

export const AdministratorRosterRpcHandlers =
  AdministratorRosterRpcHandlersOver.pipe(
    Layer.provide(
      AdministratorRoster.Default.pipe(Layer.provide(AccountRoleGrants.Default))
    )
  );
