import { Config, Effect, Option, Redacted } from "effect";
import { currentRequestHeaders } from "../../../shared/backend/workspace-request-context";
import { CustomerAuthentication } from "../backend/customer-authentication.service";
import { WorkspaceSessionAuthority } from "./rpc-session";

/**
 * The customer session a routed container request carries in its forwarded
 * `better-auth.session_token` cookie, or none when the container has no
 * session authority.
 */
export const containerCustomerAuthentication = Effect.gen(function* () {
  const sessions = yield* Effect.serviceOption(WorkspaceSessionAuthority);
  if (Option.isNone(sessions)) return Option.none();
  const secrets = yield* Config.option(Config.Redacted("BETTER_AUTH_SECRETS"));
  return Option.some(
    CustomerAuthentication.fromAuthority({
      readBetterAuthSecretsRaw: () =>
        Option.match(secrets, {
          onNone: () => undefined,
          onSome: Redacted.value,
        }),
      phases: {
        requestHeaders: currentRequestHeaders,
        loadAuthority: async () => ({
          auth: { api: { getSession: sessions.value.getSession } },
        }),
      },
    })
  );
});
