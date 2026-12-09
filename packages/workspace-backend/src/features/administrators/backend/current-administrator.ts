import type { AdministratorAccountActor } from "@deskohub/workspace-domain/features/administrators/account-role";
import { Context, Effect } from "effect";
import {
  type CustomerAccountSession,
  CustomerAuthentication,
} from "../../account/backend/customer-authentication.service";
import { AccountRoleGrants } from "./account-role-grants.service";

/**
 * The administrator an adapter authenticated for this request: the admin
 * UI's session or the CLI session's approving account. Operations that need
 * it still re-read the grant, so a revocation applies at once.
 */
export class CurrentAdministrator extends Context.Service<
  CurrentAdministrator,
  AdministratorAccountActor
>()("@deskohub-workspace/administrators/CurrentAdministrator") {}

/**
 * Who the current request acts as in the administration:
 * - `administrator`: a verified session whose account holds the role.
 * - `signed-out`: no verified session, so signing in may help.
 * - `not-administrator`: a signed-in account without the role, or one
 *   awaiting deletion.
 */
type AdministratorAccess =
  | {
      readonly kind: "administrator";
      readonly actor: AdministratorAccountActor;
    }
  | { readonly kind: "signed-out" }
  | { readonly kind: "not-administrator" };

const signedOut: AdministratorAccess = { kind: "signed-out" };
const notAdministrator: AdministratorAccess = { kind: "not-administrator" };

/** The session facts the administration access decision reads. */
type AdministratorAccessSession = Pick<
  CustomerAccountSession,
  "accountId" | "email" | "deletionRequested"
>;

/**
 * Who a request with `session` acts as in the administration, with no
 * verified session as `null`. Reads the grant from the database on every
 * call; a database failure stays in the error channel.
 */
export const administratorAccessFor = Effect.fn("Administrators.accessFor")(
  function* (session: AdministratorAccessSession | null) {
    if (session === null) {
      return signedOut;
    }
    if (session.deletionRequested) {
      return notAdministrator;
    }
    const isAdministrator = yield* (yield* AccountRoleGrants).has({
      accountId: session.accountId,
      role: "administrator",
    });
    return isAdministrator
      ? ({
          kind: "administrator",
          actor: { accountId: session.accountId, email: session.email },
        } satisfies AdministratorAccess)
      : notAdministrator;
  }
);

/**
 * Reads the session and the grant from the database on every call, so a
 * revoked grant or session takes effect on the next request. Session and
 * database failures stay in the error channel; callers fail closed.
 */
export const currentAdministratorAccess = Effect.gen(function* () {
  const session = yield* (yield* CustomerAuthentication).currentUser.pipe(
    Effect.catchTag("CustomerAccountAccessError", (error) =>
      error.reason === "unauthenticated" || error.reason === "unverified-email"
        ? Effect.succeed(null)
        : Effect.fail(error)
    )
  );
  return yield* administratorAccessFor(session);
}).pipe(Effect.withSpan("Administrators.currentAccess"));
