import { CurrentAdministrationCaller } from "@deskohub/workspace-admin-api";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import {
  AdministratorAccountNotFound,
  AdministratorReviewAccount,
  AdministratorRosterRpcs,
  AdministratorRosterUnavailable,
  AdministratorSelfRevocation,
  CallerContext,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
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
const orUnavailable = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.catchDefect(() => Effect.fail(new AdministratorRosterUnavailable()))
  );

const toRosterEntry = (grant: AccountRoleGrant) => ({
  accountId: grant.accountId,
  email: grant.email,
  grantedBy: grant.grantedBy,
  grantedAt: grant.grantedAt.toString(),
});

/**
 * The roster group as `AdminAccessRpcs` serves it, behind the caller context
 * that resolves the session the administrator gate reads.
 */
const ServedRosterRpcs = AdministratorRosterRpcs.middleware(CallerContext);

/** The roster handlers over whichever roster the caller provides. */
export const AdministratorRosterRpcHandlersOver = ServedRosterRpcs.toLayer(
  ServedRosterRpcs.of({
    "AdminAccess.listAdministrators": () =>
      Effect.flatMap(AdministratorRoster, (roster) => roster.list).pipe(
        Effect.map((grants) => grants.map(toRosterEntry)),
        Effect.mapError(() => new AdministratorRosterUnavailable()),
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
      Effect.mapError((error) => {
        switch (error._tag) {
          case "AdministratorAccountNotFoundError":
            return new AdministratorAccountNotFound();
          case "AdministratorReviewAccountError":
            return new AdministratorReviewAccount();
          default:
            return new AdministratorRosterUnavailable();
        }
      }),
      orUnavailable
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
      Effect.mapError((error) =>
        error._tag === "AdministratorSelfRevocationError"
          ? new AdministratorSelfRevocation()
          : new AdministratorRosterUnavailable()
      ),
      orUnavailable
    ),
  })
);

export const AdministratorRosterRpcHandlers =
  AdministratorRosterRpcHandlersOver.pipe(
    Layer.provide(
      AdministratorRoster.Default.pipe(Layer.provide(AccountRoleGrants.Default))
    )
  );
