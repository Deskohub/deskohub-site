import {
  AdministrationAccessRpcs,
  AdministrationAccessUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect } from "effect";
import { callerSession } from "../account/auth/rpc-session";
import { administratorAccessFor } from "./backend/current-administrator";

/**
 * The website's administration page gate over the session the caller context
 * already resolved, decided by the website's own
 * {@link administratorAccessFor}, not `RequireAdministrator`: an unverified
 * email counts as signed out, a pending deletion refuses, and otherwise the
 * grant read alone decides, without the session's review flag. A failed
 * session or grant read fails closed.
 */
export const AdministrationAccessRpcHandlers = AdministrationAccessRpcs.toLayer(
  AdministrationAccessRpcs.of({
    "AdminAccess.currentAccess": () =>
      callerSession.pipe(
        Effect.map((session) =>
          session === null
            ? null
            : {
                accountId: session.customer.accountId,
                email: session.customer.email,
                deletionRequested: session.deletionPending,
              }
        ),
        Effect.catchTag("CallerEmailUnverified", () => Effect.succeed(null)),
        Effect.flatMap(administratorAccessFor),
        Effect.map(({ kind }) => kind),
        Effect.tapError(() =>
          Effect.logWarning(
            "The administration page access could not be read.",
            { code: "administrator.request-access" }
          )
        ),
        Effect.mapError(() => new AdministrationAccessUnavailable())
      ),
  })
);
