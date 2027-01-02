import { AdministrationAccountId } from "@deskohub/workspace-admin-api/identifiers";
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { Mutation } from "../cache-tags";
import { CallerContext, RequireAdministrator } from "../caller";

const Instant = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/)
);

/** One administrator grant with the login emails an operator recognizes. */
export const AdministratorRosterEntry = Schema.Struct({
  accountId: AdministrationAccountId,
  email: Schema.String,
  /** Null when a bootstrap granted the role or the granter was deleted. */
  grantedBy: Schema.NullOr(
    Schema.Struct({ accountId: AdministrationAccountId, email: Schema.String })
  ),
  grantedAt: Instant,
  /**
   * Whether this grant belongs to the acting administrator. Absent from a
   * backend that predates this field.
   */
  isCurrentAccount: Schema.optionalKey(Schema.Boolean),
});

export const GrantAdministratorRequest = Schema.Struct({
  email: Schema.String,
});

export const RevokeAdministratorRequest = Schema.Struct({
  accountId: AdministrationAccountId,
});

/** No active account signs in with the email. */
export class AdministratorAccountNotFound extends Schema.TaggedError<AdministratorAccountNotFound>()(
  "AdministratorAccountNotFound",
  {}
) {}

/** The email belongs to a review account, which never holds the role. */
export class AdministratorReviewAccount extends Schema.TaggedError<AdministratorReviewAccount>()(
  "AdministratorReviewAccount",
  {}
) {}

/** The administrator tried to revoke their own grant. */
export class AdministratorSelfRevocation extends Schema.TaggedError<AdministratorSelfRevocation>()(
  "AdministratorSelfRevocation",
  {}
) {}

/** The roster couldn't be read or changed. */
export class AdministratorRosterUnavailable extends Schema.TaggedError<AdministratorRosterUnavailable>()(
  "AdministratorRosterUnavailable",
  {}
) {}

/** Who holds the administrator role. */
export class AdministratorRosterRpcs extends RpcGroup.make(
  Rpc.make("AdminAccess.listAdministrators", {
    success: Schema.Array(AdministratorRosterEntry),
    error: AdministratorRosterUnavailable,
  }),
  Rpc.make("AdminAccess.grantAdministrator", {
    payload: GrantAdministratorRequest,
    success: Mutation(
      Schema.Struct({ changed: Schema.Boolean, email: Schema.String })
    ),
    error: Schema.Union([
      AdministratorAccountNotFound,
      AdministratorReviewAccount,
      AdministratorRosterUnavailable,
    ]),
  }),
  Rpc.make("AdminAccess.revokeAdministrator", {
    payload: RevokeAdministratorRequest,
    success: Mutation(Schema.Struct({ changed: Schema.Boolean })),
    error: Schema.Union([
      AdministratorSelfRevocation,
      AdministratorRosterUnavailable,
    ]),
  })
)
  .middleware(RequireAdministrator)
  .middleware(CallerContext) {}
