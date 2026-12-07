import {
  CustomerAccountAccessError,
  customerAccountUnavailable,
} from "@deskohub/workspace-domain/features/account/customer-account";
import { Caller } from "@deskohub/workspace-rpc";
import { getSessionCookie } from "better-auth/cookies";
import { Effect, Option } from "effect";
import { decodeCustomerAccountSession } from "../auth/customer-account-session";
import { WorkspaceSessionAuthority } from "../auth/rpc-session";

export const rpcCustomerAuthentication = Effect.gen(function* () {
  const authority = yield* Effect.serviceOption(WorkspaceSessionAuthority);
  return Effect.gen(function* () {
    const caller = yield* Caller;
    if (caller.cookie === undefined) return null;
    const headers = new Headers({ cookie: caller.cookie });
    if (!getSessionCookie(headers)) return null;
    if (Option.isNone(authority)) {
      return yield* customerAccountUnavailable("authentication.session");
    }
    return yield* Effect.tryPromise({
      try: () =>
        authority.value.getSession({
          headers,
          query: { disableRefresh: true, disableCookieCache: true },
        }),
      catch: () => customerAccountUnavailable("authentication.session"),
    }).pipe(
      Effect.flatMap((session) =>
        decodeCustomerAccountSession(session).pipe(
          Effect.mapError(({ reason }) =>
            reason === "unavailable"
              ? customerAccountUnavailable("authentication.session")
              : new CustomerAccountAccessError({ reason })
          )
        )
      )
    );
  });
});
