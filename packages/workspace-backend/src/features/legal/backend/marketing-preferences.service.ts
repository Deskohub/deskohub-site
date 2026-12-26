import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import {
  CustomerAccountAccessError,
  isCustomerAccountRefusal,
} from "@deskohub/workspace-domain/features/account/customer-account";
import type {
  MarketingPreferencesMutationFailureReason,
  MarketingPreferencesRejection,
  MarketingPreferencesRejectionReason,
  MarketingPreferencesState,
} from "@deskohub/workspace-domain/features/legal/marketing-preferences";
import { Context, Data, Effect, Layer, Result } from "effect";
import { logUnavailableFailure } from "../../../shared/answer-unavailable";
import { CurrentCustomerAccount } from "../../account/backend/current-customer-account";
import { requireLinkedCustomerAccount } from "../../account/backend/linked-customer-account";
import { MarketingManagementService } from "./marketing-management.service";
import { MarketingManagementCookies } from "./marketing-management-cookies";
import {
  getMarketingManagementDismissalContext,
  getPendingMarketingManagementContext,
  isInvalidMarketingManagementCredential,
  type MarketingManagementCookies as MarketingManagementCookieValues,
  type MarketingPreferencesAuthority,
  matchesMarketingManagementContext,
  resolveMarketingPreferencesAuthority,
} from "./marketing-preferences-authority";
import { PublishedMarketingConsentLedger as MarketingConsentLedger } from "./published-marketing-consent-ledger";

export type SaveMarketingPreferencesInput = {
  readonly source: "link" | "account";
  readonly context: string;
  readonly granted: boolean;
  readonly locale: Locale;
};

export type ManagementContext = { readonly context: string };
export type AccountPreferences =
  | CurrentCustomerAccount
  | MarketingConsentLedger;
export type MarketingPreferencesMutationResult<S extends string> =
  | { readonly status: S }
  | MarketingPreferencesRejection;

export class MarketingPreferencesMutationError extends Data.TaggedError(
  "MarketingPreferencesMutationError"
)<{
  readonly reason: MarketingPreferencesMutationFailureReason;
  /** Why the signed-in account, when it is the authority, can't be resolved. */
  readonly account?: CustomerAccountAccessError;
  readonly cause?: unknown;
}> {
  static unavailable = (cause: unknown) =>
    new MarketingPreferencesMutationError({ reason: "unavailable", cause });
}

/**
 * Whether the signed-in account, as the authority, refused the operation,
 * rather than a read or write failing.
 */
export const isMarketingPreferencesRefusal = ({
  reason,
  account,
}: MarketingPreferencesMutationError) =>
  reason !== "unavailable" || isCustomerAccountRefusal(account);

interface IMarketingPreferences {
  readonly read: Effect.Effect<
    MarketingPreferencesState,
    MarketingPreferencesMutationError,
    AccountPreferences
  >;
  readonly save: (
    input: SaveMarketingPreferencesInput
  ) => Effect.Effect<
    MarketingPreferencesMutationResult<"saved">,
    MarketingPreferencesMutationError,
    AccountPreferences
  >;
  readonly confirm: (
    input: ManagementContext
  ) => Effect.Effect<
    MarketingPreferencesMutationResult<"confirmed">,
    MarketingPreferencesMutationError
  >;
  readonly clear: (
    input: ManagementContext
  ) => Effect.Effect<
    MarketingPreferencesMutationResult<"cleared">,
    MarketingPreferencesMutationError
  >;
}

export class MarketingPreferences extends Context.Service<
  MarketingPreferences,
  IMarketingPreferences
>()("@deskohub-workspace/legal/MarketingPreferences") {
  static Default = Layer.effect(this, makeMarketingPreferences("state"));

  /**
   * Marketing preferences for a client that holds no e-mail-link management
   * credentials, such as the native app through the customer HTTP API: read
   * and save always resolve the signed-in account's authority, and fail with
   * why it can't be resolved.
   */
  static AccountScopedDefault = Layer.effect(
    this,
    makeMarketingPreferences("failure")
  );
}

/**
 * How a read answers when no authority resolves: as the `unavailable` state
 * the site's page shows, or as the failure, which says why the signed-in
 * account couldn't be resolved.
 */
type UnresolvedAuthorityRead = "state" | "failure";

function makeMarketingPreferences(
  unresolvedAuthority: UnresolvedAuthorityRead
) {
  return Effect.gen(function* () {
    const cookies = yield* MarketingManagementCookies;
    const management = yield* MarketingManagementService;
    // Only read/save need account and ledger capabilities. Keep them on those
    // operations so confirmation/dismissal can run without account configuration.
    const resolveAuthority = (values: MarketingManagementCookieValues) =>
      Effect.flatMap(CurrentCustomerAccount, (current) =>
        resolveMarketingPreferencesAuthority(values, {
          resolveAccount: () =>
            requireLinkedCustomerAccount.pipe(
              Effect.provideService(CurrentCustomerAccount, current)
            ),
          resolveManagementSession: management.resolve,
        })
      ).pipe(
        Effect.mapError(
          (failure) =>
            new MarketingPreferencesMutationError({
              reason: failure.reason,
              ...(failure.account && { account: failure.account }),
              ...(failure.reason === "unavailable" &&
                !isCustomerAccountRefusal(failure.account) && {
                  cause: failure.account ?? failure.cause,
                }),
            })
        )
      );
    const loadAuthority = cookies.read.pipe(
      Effect.mapError(MarketingPreferencesMutationError.unavailable),
      Effect.flatMap(resolveAuthority)
    );
    const pendingAuthority = cookies.read.pipe(
      Effect.mapError(MarketingPreferencesMutationError.unavailable),
      Effect.flatMap((values) =>
        resolveMarketingPreferencesAuthority(values, {
          // Missing pending authority must never fall through to the account.
          resolveAccount: () =>
            Effect.fail(
              new CustomerAccountAccessError({ reason: "unavailable" })
            ),
          resolveManagementSession: management.resolve,
        })
      ),
      Effect.mapError((failure) =>
        failure.reason === "unavailable"
          ? MarketingPreferencesMutationError.unavailable(failure)
          : mutationError(failure.reason)
      )
    );
    const checkPending = (input: ManagementContext) =>
      pendingAuthority.pipe(
        Effect.filterOrFail(
          (
            authority
          ): authority is Extract<
            MarketingPreferencesAuthority,
            { readonly kind: "pending" }
          > =>
            authority.kind === "pending" && authority.context === input.context,
          () => mutationError("stale-context")
        )
      );
    const checkPendingContext = (input: ManagementContext) =>
      cookies.read.pipe(
        Effect.mapError(MarketingPreferencesMutationError.unavailable),
        Effect.filterOrFail(
          (values) =>
            values.pending !== undefined &&
            getPendingMarketingManagementContext(values.pending) ===
              input.context,
          () => mutationError("stale-context")
        )
      );
    const checkDismissal = (input: ManagementContext) =>
      cookies.read.pipe(
        Effect.mapError(MarketingPreferencesMutationError.unavailable),
        Effect.filterOrFail(
          (values) =>
            getMarketingManagementDismissalContext(values) === input.context,
          () => mutationError("stale-context")
        )
      );

    return {
      read: readPreferences(
        cookies,
        resolveAuthority,
        unresolvedAuthority
      ).pipe(Effect.withSpan("MarketingPreferences.read")),
      save: Effect.fn("MarketingPreferences.save")((input) =>
        Effect.Do.pipe(
          Effect.bind("authority", () => loadAuthority),
          Effect.tap(({ authority }) =>
            Effect.fail(
              mutationError(
                authority.kind === "pending"
                  ? "pending-confirmation-required"
                  : "stale-context"
              )
            ).pipe(
              Effect.when(
                Effect.succeed(
                  !matchesMarketingManagementContext(
                    authority,
                    input.source,
                    input.context
                  )
                )
              )
            )
          ),
          Effect.bind("current", () =>
            loadAuthority.pipe(
              Effect.filterOrFail(
                (authority) =>
                  matchesMarketingManagementContext(
                    authority,
                    input.source,
                    input.context
                  ),
                () => mutationError("stale-context")
              )
            )
          ),
          Effect.bind("ledger", () => MarketingConsentLedger),
          Effect.tap(({ current, ledger }) =>
            ledger
              .record(
                input.granted
                  ? {
                      customerId: current.customerId,
                      locale: input.locale,
                      choice: "grant",
                      mode: "explicit",
                      channel: input.source,
                    }
                  : {
                      customerId: current.customerId,
                      locale: input.locale,
                      choice: "withdraw",
                    }
              )
              .pipe(
                Effect.mapError(MarketingPreferencesMutationError.unavailable)
              )
          ),
          Effect.as({ status: "saved" as const }),
          settleMutationRejection
        )
      ),
      confirm: Effect.fn("MarketingPreferences.confirm")((input) =>
        Effect.Do.pipe(
          Effect.bind("pending", () => checkPending(input)),
          // Revalidate before consuming the single-use credential.
          Effect.tap(() => checkPendingContext(input)),
          Effect.bind("exchanged", ({ pending }) =>
            management
              .exchange(pending.rawPending)
              .pipe(
                Effect.mapError((failure) =>
                  isInvalidMarketingManagementCredential(failure)
                    ? mutationError("invalid-link")
                    : MarketingPreferencesMutationError.unavailable(failure)
                )
              )
          ),
          // Check only cookie context after exchange, never resolve the consumed token.
          Effect.tap(() => checkPendingContext(input)),
          Effect.tap(({ exchanged }) =>
            cookies
              .setSession(exchanged)
              .pipe(
                Effect.mapError(MarketingPreferencesMutationError.unavailable)
              )
          ),
          Effect.as({ status: "confirmed" as const }),
          settleMutationRejection
        )
      ),
      clear: Effect.fn("MarketingPreferences.clear")((input) =>
        Effect.Do.pipe(
          Effect.tap(() => checkDismissal(input)),
          Effect.bind("current", () => checkDismissal(input)),
          Effect.tap(({ current }) =>
            Effect.forEach(
              current.session === undefined ? [] : [current.session],
              (session) =>
                management
                  .revoke(session)
                  .pipe(
                    Effect.catch((failure) =>
                      isInvalidMarketingManagementCredential(failure)
                        ? Effect.void
                        : Effect.fail(
                            MarketingPreferencesMutationError.unavailable(
                              failure
                            )
                          )
                    )
                  )
            )
          ),
          // Revocation may have succeeded on an earlier attempt. Do not resolve
          // the revoked session, so a failed cookie write remains retryable.
          Effect.tap(() => checkDismissal(input)),
          Effect.tap(() =>
            cookies.clear.pipe(
              Effect.mapError(MarketingPreferencesMutationError.unavailable)
            )
          ),
          Effect.as({ status: "cleared" as const }),
          settleMutationRejection
        )
      ),
    } satisfies IMarketingPreferences;
  });
}

function readPreferences(
  cookies: MarketingManagementCookies["Service"],
  resolveAuthority: (
    values: MarketingManagementCookieValues
  ) => Effect.Effect<
    MarketingPreferencesAuthority,
    MarketingPreferencesMutationError,
    CurrentCustomerAccount
  >,
  unresolvedAuthority: UnresolvedAuthorityRead
) {
  return Effect.Do.pipe(
    Effect.bind("values", () =>
      cookies.read.pipe(
        Effect.mapError(MarketingPreferencesMutationError.unavailable)
      )
    ),
    Effect.let("dismissalContext", ({ values }) =>
      getMarketingManagementDismissalContext(values)
    ),
    Effect.bind("authority", ({ values }) =>
      resolveAuthority(values).pipe(Effect.result)
    ),
    Effect.flatMap(
      ({
        authority,
        dismissalContext,
      }): Effect.Effect<
        MarketingPreferencesState,
        MarketingPreferencesMutationError,
        MarketingConsentLedger
      > => {
        if (Result.isFailure(authority)) {
          if (unresolvedAuthority === "failure") {
            return Effect.fail(authority.failure);
          }
          if (authority.failure.reason === "invalid-link") {
            return Effect.succeed({ status: "invalid-link", dismissalContext });
          }
          const unavailable = Effect.succeed({
            status: "unavailable",
          } as const);
          // The page shows the unavailable state, not an error.
          return isMarketingPreferencesRefusal(authority.failure)
            ? unavailable
            : Effect.andThen(
                logUnavailableFailure("unavailable", authority.failure),
                unavailable
              );
        }
        const current = authority.success;
        if (current.kind === "pending")
          return Effect.succeed({
            status: "pending-link",
            context: current.context,
            dismissalContext,
          });
        return Effect.flatMap(MarketingConsentLedger, (ledger) =>
          ledger.status(current.customerId)
        ).pipe(
          Effect.mapError(MarketingPreferencesMutationError.unavailable),
          Effect.map(
            (status): MarketingPreferencesState =>
              current.kind === "link"
                ? {
                    status,
                    source: current.source,
                    context: current.context,
                    dismissalContext,
                  }
                : { status, source: current.source, context: current.context }
          )
        );
      }
    )
  );
}

function mutationError(reason: MarketingPreferencesMutationFailureReason) {
  return new MarketingPreferencesMutationError({ reason });
}

function settleMutationRejection<A, E, R>(
  effect: Effect.Effect<A, E | MarketingPreferencesMutationError, R>
) {
  return effect.pipe(
    Effect.catchIf(
      (
        failure
      ): failure is MarketingPreferencesMutationError & {
        readonly reason: MarketingPreferencesRejectionReason;
      } =>
        failure instanceof MarketingPreferencesMutationError &&
        failure.reason !== "unavailable",
      ({ reason }) =>
        Effect.succeed<MarketingPreferencesRejection>({
          status: "rejected",
          reason,
        })
    )
  );
}
