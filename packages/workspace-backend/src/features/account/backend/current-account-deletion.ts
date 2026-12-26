import type {
  CustomerAccountAccessError,
  CustomerAccountId,
} from "@deskohub/workspace-domain/features/account/customer-account";
import { Effect, Match } from "effect";
import { logUnavailableFailure } from "../../../shared/answer-unavailable";
import {
  CustomerAccountDeletionEndpoint,
  type CustomerAccountDeletionEndpointResult,
} from "../auth/delete-account-endpoint";
import { requireVerifiedSession } from "./verified-customer-session";

export type CustomerAccountDeletionResult =
  | { readonly status: "deleted" }
  | { readonly status: "reauthentication-required" }
  | { readonly status: "refused" }
  | { readonly status: "failed" };

/**
 * A deletion's outcome as its caller applies it: a deletion carries the
 * Set-Cookie headers that clear the browser's session cookies, and the
 * deleted account, whose PostHog person the caller anonymises.
 */
export type CustomerAccountDeletionOutcome =
  | {
      readonly status: "deleted";
      readonly accountId: CustomerAccountId;
      readonly setCookies: readonly string[];
    }
  | Exclude<CustomerAccountDeletionResult, { readonly status: "deleted" }>;

/**
 * Deletes the current session's account, exclusively through Better Auth's
 * public delete-user endpoint, so its session-freshness gate and the
 * provider-first beforeDelete hook stay the single identity-deletion path. A
 * stale or missing session asks for reauthentication; a shared review
 * account is refused for good; an unreadable session or a retryable provider
 * failure reports a retryable failure and keeps the durable deletion marker
 * and the account untouched. Every outcome is a result; only fixed codes are
 * logged.
 *
 * It requires the verified session, not an active account: a session whose
 * account already awaits deletion, after an earlier attempt failed, must be
 * able to retry. `requestHeaders` are the caller's, whose cookies carry the
 * session Better Auth deletes.
 */
export const requestAccountDeletion = <R>(
  requestHeaders: Effect.Effect<Headers, unknown, R>
) =>
  requireVerifiedSession.pipe(
    Effect.matchEffect({
      onFailure: (failure) => refuseSessionDeletion(failure),
      onSuccess: ({ accountId }) =>
        deleteThroughEndpoint(requestHeaders).pipe(
          Effect.map(
            (outcome): CustomerAccountDeletionOutcome =>
              outcome.status === "deleted" ? { ...outcome, accountId } : outcome
          )
        ),
    }),
    Effect.map((outcome): CustomerAccountDeletionOutcome => outcome),
    Effect.withSpan("account.requestCurrentAccountDeletion")
  );

/**
 * A session that can't delete: a missing, unverified or unlinked one asks
 * for reauthentication; an unconfigured or unreadable one is a retryable
 * failure, logged by its fixed code.
 */
const refuseSessionDeletion = (failure: CustomerAccountAccessError) =>
  Match.value(failure.reason).pipe(
    Match.when(
      Match.is("unauthenticated", "unverified-email", "link-required"),
      () => Effect.succeed({ status: "reauthentication-required" } as const)
    ),
    Match.when(Match.is("not-configured", "unavailable"), () =>
      logIncompleteDeletion({
        code: "account.delete.session",
        reason: failure.reason,
        diagnostic: failure.diagnostic,
        cause: failure,
      }).pipe(Effect.as({ status: "failed" } as const))
    ),
    Match.exhaustive
  );

/**
 * Deletes through the endpoint with the request's headers. Unreadable
 * headers are an unexpected failure; a failure reaches the caller without
 * its diagnostic code, which only the log keeps.
 */
const deleteThroughEndpoint = <R>(
  requestHeaders: Effect.Effect<Headers, unknown, R>
) =>
  Effect.Do.pipe(
    Effect.bind("endpoint", () => CustomerAccountDeletionEndpoint),
    Effect.bind("result", ({ endpoint }) =>
      requestHeaders.pipe(
        Effect.flatMap(endpoint.deleteCurrentAccount),
        Effect.catch((error) =>
          Effect.as(logUnavailableFailure("failed", error), {
            status: "failed",
            code: "account.delete.unexpected",
          } satisfies CustomerAccountDeletionEndpointResult)
        )
      )
    ),
    Effect.flatMap(({ result }) =>
      Match.value(result).pipe(
        Match.discriminatorsExhaustive("status")({
          deleted: (deleted) => Effect.succeed(deleted),
          "reauthentication-required": (stale) => Effect.succeed(stale),
          refused: (refused) => Effect.succeed(refused),
          failed: ({ code }) =>
            logIncompleteDeletion({ code }).pipe(
              Effect.as({ status: "failed" } as const)
            ),
        })
      )
    )
  );

/** The fixed code, and the session failure's reason, of a logged failure. */
type IncompleteDeletionLog = {
  readonly code:
    | "account.delete.session"
    | Extract<
        CustomerAccountDeletionEndpointResult,
        { readonly status: "failed" }
      >["code"];
  readonly reason?: CustomerAccountAccessError["reason"];
  readonly diagnostic?: CustomerAccountAccessError["diagnostic"];
  readonly cause?: CustomerAccountAccessError;
};

const logIncompleteDeletion = ({
  cause,
  ...annotations
}: IncompleteDeletionLog) =>
  Effect.log(
    "Customer account deletion did not complete",
    ...(cause === undefined ? [] : [{ cause }])
  ).pipe(Effect.annotateLogs(annotations));
