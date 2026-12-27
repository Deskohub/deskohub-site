import {
  AdministrationAccessRpcs,
  AdministrationAccessUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect } from "effect";
import { answerUnavailable } from "../../shared/answer-unavailable";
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
        answerUnavailable(
          () => new AdministrationAccessUnavailable(),
          // The caller context logged why it couldn't read the session.
          (failure) =>
            failure._tag === "CallerAuthenticationUnavailable"
              ? new AdministrationAccessUnavailable()
              : undefined
        )
      ),
  })
);
