import { CurrentAdministrationCaller } from "@deskohub/workspace-admin-api";
import { CurrentCustomerSession } from "@deskohub/workspace-customer-api";
import {
  Caller,
  CallerAuthenticationUnavailable,
  CallerForbidden,
  CallerUnauthenticated,
  RequireAdministrator,
  RequireCustomer,
} from "@deskohub/workspace-rpc";
import { getSessionCookie } from "better-auth/cookies";
import { Context, Effect, Layer, Option } from "effect";
import { AccountRoleGrants } from "../../administrators/backend/account-role-grants.service";
import type { ReviewAccounts } from "../../review-accounts/backend/review-accounts.repository";
import {
  type AuthoritySession,
  decodeCustomerAccountSession,
} from "./customer-account-session";

interface SessionApi {
  readonly getSession: (input: {
    readonly headers: Headers;
    readonly query: {
      readonly disableRefresh: true;
      readonly disableCookieCache: true;
    };
  }) => Promise<AuthoritySession>;
}

export class WorkspaceSessionAuthority extends Context.Service<
  WorkspaceSessionAuthority,
  SessionApi
>()("@deskohub/workspace-backend/WorkspaceSessionAuthority") {}

export const resolveRpcSession = Effect.fnUntraced(function* (
  cookie: string | undefined,
  authority: Option.Option<SessionApi>,
  reviews: Option.Option<typeof ReviewAccounts.Service>
) {
  if (cookie === undefined) return Option.none();
  const headers = new Headers({ cookie });
  if (!getSessionCookie(headers)) return Option.none();
  if (Option.isNone(authority) || Option.isNone(reviews)) {
    return yield* new CallerAuthenticationUnavailable();
  }

  return yield* Effect.tryPromise({
    try: () =>
      authority.value.getSession({
        headers,
        query: { disableRefresh: true, disableCookieCache: true },
      }),
    catch: () => new CallerAuthenticationUnavailable(),
  }).pipe(
    Effect.flatMap((session) =>
      decodeCustomerAccountSession(session).pipe(
        Effect.catch(({ reason }) =>
          reason === "unavailable"
            ? Effect.fail(new CallerAuthenticationUnavailable())
            : Effect.succeed(null)
        )
      )
    ),
    Effect.flatMap((session) =>
      session === null
        ? Effect.succeedNone
        : reviews.value.isReviewAccount(session.accountId).pipe(
            Effect.mapError(() => new CallerAuthenticationUnavailable()),
            Effect.map((review) =>
              Option.some({
                customer: {
                  accountId: session.accountId,
                  email: session.email,
                  locale: session.localePreference ?? null,
                },
                deletionPending: session.deletionRequested,
                review,
              })
            )
          )
    )
  );
});

const requiredSession = Effect.gen(function* () {
  const { session } = yield* Caller;
  if (session === undefined) return yield* new CallerUnauthenticated();
  const resolved = yield* Effect.fromResult(session);
  if (Option.isNone(resolved)) return yield* new CallerUnauthenticated();
  const { customer, deletionPending, review } = resolved.value;
  if (deletionPending || review) return yield* new CallerForbidden();
  return customer;
});

export const RequireCustomerLive = Layer.succeed(RequireCustomer, (effect) =>
  Effect.flatMap(requiredSession, (session) =>
    Effect.provideService(effect, CurrentCustomerSession, session)
  )
);

export const RequireAdministratorLive = Layer.effect(
  RequireAdministrator,
  Effect.map(
    AccountRoleGrants,
    (grants) => (effect) =>
      Effect.flatMap(requiredSession, ({ accountId, email }) =>
        grants.has({ accountId, role: "administrator" }).pipe(
          Effect.mapError(() => new CallerAuthenticationUnavailable()),
          Effect.filterOrFail(Boolean, () => new CallerForbidden()),
          Effect.andThen(
            Effect.provideService(effect, CurrentAdministrationCaller, {
              actor: { accountId, email },
              channel: { _tag: "AdminUi" },
            })
          )
        )
      )
  )
);
