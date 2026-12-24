import { APIError } from "better-auth";
import { Context, Effect, Layer } from "effect";
import { logUnavailableFailure } from "../../../shared/answer-unavailable";

export type CustomerAccountDeletionEndpointResult =
  | { readonly status: "deleted"; readonly setCookies: readonly string[] }
  | { readonly status: "reauthentication-required" }
  | { readonly status: "refused" }
  | {
      readonly status: "failed";
      readonly code: "account.delete.endpoint" | "account.delete.unexpected";
    };

interface ICustomerAccountDeletionEndpoint {
  /**
   * Deletes the account whose session `requestHeaders` carry. Every
   * rejection becomes its closed, censored result; nothing fails.
   */
  readonly deleteCurrentAccount: (
    requestHeaders: Headers
  ) => Effect.Effect<CustomerAccountDeletionEndpointResult>;
}

/**
 * Runs account deletion exclusively through Better Auth's public delete-user
 * endpoint, so its session-freshness gate and the provider-first beforeDelete
 * hook stay the single identity-deletion path. Better Auth names stay inside
 * the auth boundary; callers see only the closed result union.
 */
export class CustomerAccountDeletionEndpoint extends Context.Service<
  CustomerAccountDeletionEndpoint,
  ICustomerAccountDeletionEndpoint
>()("@deskohub-workspace/account/CustomerAccountDeletionEndpoint") {}

/** Better Auth's delete-user call, answering the response headers it set. */
export type DeleteUserThroughBetterAuth = (
  requestHeaders: Headers
) => Promise<Headers>;

/** The container Better Auth instance's delete-user call. */
export class AccountDeletionAuthority extends Context.Service<
  AccountDeletionAuthority,
  { readonly deleteUser: DeleteUserThroughBetterAuth }
>()("@deskohub/workspace-backend/AccountDeletionAuthority") {}

/**
 * The endpoint over one Better Auth instance's delete-user call: its
 * Set-Cookie headers, which clear the session cookies, come back with a
 * deletion.
 */
export const makeCustomerAccountDeletionEndpoint = (
  deleteUser: DeleteUserThroughBetterAuth
) =>
  Layer.succeed(CustomerAccountDeletionEndpoint, {
    deleteCurrentAccount: (requestHeaders) =>
      Effect.tryPromise({
        try: async () => {
          const headers = await deleteUser(requestHeaders);
          return {
            status: "deleted",
            setCookies: headers.getSetCookie(),
          } as const;
        },
        catch: (cause) => cause,
      }).pipe(
        Effect.catch((cause) => {
          const rejection = toDeletionRejection(cause);
          // `beforeDelete` logs its own failure, which Better Auth words as an
          // `APIError`; nothing else logs any other.
          return rejection.status === "failed" && !(cause instanceof APIError)
            ? Effect.as(logUnavailableFailure("failed", cause), rejection)
            : Effect.succeed(rejection);
        }),
        Effect.withSpan("CustomerAccountDeletionEndpoint.deleteCurrentAccount")
      ),
  });

/** The closed result of a rejected deletion, without Better Auth's names. */
const toDeletionRejection = (
  cause: unknown
): CustomerAccountDeletionEndpointResult => {
  if (!(cause instanceof APIError)) {
    return { status: "failed", code: "account.delete.unexpected" };
  }
  if (
    cause.body?.code === "SESSION_EXPIRED" ||
    cause.body?.code === "UNAUTHORIZED"
  ) {
    return { status: "reauthentication-required" };
  }
  if (cause.body?.code === "REVIEW_ACCOUNT_DELETION_REFUSED") {
    return { status: "refused" };
  }
  return { status: "failed", code: "account.delete.endpoint" };
};
