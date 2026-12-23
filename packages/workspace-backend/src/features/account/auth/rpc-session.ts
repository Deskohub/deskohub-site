import { CurrentAdministrationCaller } from "@deskohub/workspace-admin-api";
import { CurrentCustomerSession } from "@deskohub/workspace-customer-api";
import {
  Caller,
  CallerAuthenticationUnavailable,
  CallerDeletionPending,
  CallerEmailUnverified,
  CallerForbidden,
  CallerUnauthenticated,
  RequireAdministrator,
  RequireCustomer,
} from "@deskohub/workspace-rpc";
import { getSessionCookie } from "better-auth/cookies";
import { Context, Effect, Layer, Option } from "effect";
import { answerUnavailable } from "../../../shared/answer-unavailable";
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
    yield* Effect.logError("RPC session can't be read without its services", {
      sessionAuthority: Option.isSome(authority),
      reviewAccounts: Option.isSome(reviews),
    });
    return yield* new CallerAuthenticationUnavailable();
  }

  return yield* Effect.tryPromise(() =>
    authority.value.getSession({
      headers,
      query: { disableRefresh: true, disableCookieCache: true },
    })
  ).pipe(
    Effect.flatMap((session) =>
      decodeCustomerAccountSession(session).pipe(
        Effect.catchIf(
          ({ reason }) => reason === "unauthenticated",
          () => Effect.succeed(null)
        )
      )
    ),
    Effect.flatMap((session) =>
      session === null
        ? Effect.succeedNone
        : reviews.value.isReviewAccount(session.accountId).pipe(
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
    ),
    answerUnavailable(
      () => new CallerAuthenticationUnavailable(),
      (failure) =>
        failure._tag === "CustomerSessionDecodeError" &&
        failure.reason === "unverified-email"
          ? new CallerEmailUnverified()
          : undefined
    )
  );
});

/**
 * The session the caller context resolved for this call, or `null` without
 * one. A session it couldn't resolve fails, and so does a call it never
 * resolved one for.
 */
export const callerSession = Effect.gen(function* () {
  const { session } = yield* Caller;
  if (session === undefined) {
    return yield* new CallerAuthenticationUnavailable();
  }
  return Option.getOrNull(yield* Effect.fromResult(session));
});

const requiredSession = Effect.gen(function* () {
  const { session } = yield* Caller;
  if (session === undefined) return yield* new CallerUnauthenticated();
  const resolved = yield* Effect.fromResult(session);
  if (Option.isNone(resolved)) return yield* new CallerUnauthenticated();
  return resolved.value;
});

const requiredActiveCustomer = Effect.gen(function* () {
  const { customer, deletionPending, review } = yield* requiredSession;
  if (deletionPending) return yield* new CallerDeletionPending();
  if (review) return yield* new CallerForbidden();
  return customer;
});

export const RequireCustomerLive = Layer.succeed(RequireCustomer, (effect) =>
  Effect.flatMap(requiredActiveCustomer, (customer) =>
    Effect.provideService(effect, CurrentCustomerSession, customer)
  )
);

export const RequireAdministratorLive = Layer.effect(
  RequireAdministrator,
  Effect.map(
    AccountRoleGrants,
    (grants) => (effect) =>
      Effect.flatMap(
        requiredSession.pipe(
          Effect.catchTag("CallerEmailUnverified", () =>
            Effect.fail(new CallerUnauthenticated())
          )
        ),
        ({ customer, deletionPending, review }) => {
          if (deletionPending || review)
            return Effect.fail(new CallerForbidden());
          const { accountId, email } = customer;
          return grants.has({ accountId, role: "administrator" }).pipe(
            answerUnavailable(() => new CallerAuthenticationUnavailable()),
            Effect.filterOrFail(Boolean, () => new CallerForbidden()),
            Effect.andThen(
              Effect.provideService(effect, CurrentAdministrationCaller, {
                actor: { accountId, email },
                channel: { _tag: "AdminUi" },
              })
            )
          );
        }
      )
  )
);
