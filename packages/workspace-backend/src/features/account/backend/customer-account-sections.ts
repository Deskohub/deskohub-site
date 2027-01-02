import {
  CustomerAccountAccessError,
  type CustomerAccountId,
  customerAccountUnavailable,
  mapCustomerAccountFailure,
} from "@deskohub/workspace-domain/features/account/customer-account";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { Context, Data, Effect, Layer, Option } from "effect";
import { WorkspaceDatabaseAdvisoryLock } from "../../../db/postgres-advisory-lock";
import {
  holdCustomerAccountAndPassPurchase,
  holdsCustomerAccountSection,
  WorkspaceLockSections,
} from "../../../db/workspace-locks";
import { CustomerAccountLinkRepository } from "./customer-account-link.repository";
import { CustomerAuthentication } from "./customer-authentication.service";

/**
 * The account whose lock the enclosing section holds and whose state it
 * rechecked under that lock. `email` is the account's immutable login email,
 * read under the lock. Only a section provides it, so a step that declares it
 * in its requirements can only run held.
 */
export class HeldCustomerAccount extends Context.Service<
  HeldCustomerAccount,
  {
    readonly accountId: CustomerAccountId;
    readonly email: string;
  }
>()("@deskohub-workspace/account/HeldCustomerAccount") {}

/**
 * What a section rechecks under the lock before its work runs:
 *
 * - `session`: the session re-read under the lock is this account's, and the
 *   account exists with no deletion marker.
 * - `active`: the account exists with no deletion marker. No session read,
 *   for callers that read the session just before the lock or act for a
 *   given account.
 * - `present`: the account exists; a deletion marker is tolerated. Only
 *   deletion uses it, because it writes that marker and must stay retryable.
 */
type CustomerAccountRecheck = "session" | "active" | "present";

export type CustomerAccountSectionOptions = {
  /** Defaults to `session`. */
  readonly recheck?: CustomerAccountRecheck;
  /** Take this pass order key with the account key on the same connection. */
  readonly passPurchaseOrderId?: OrderId;
};

/**
 * Work for the signed-in account, or for an anonymous visitor when the
 * account is null, so the state it creates can name its author.
 */
type OptionalAccountSection<A, E, R> = (
  accountId: CustomerAccountId | null
) => Effect.Effect<A, E, R>;

interface ICustomerAccountSections {
  /** The current session's account, before a section acquires its locks. */
  readonly currentAccountId: Effect.Effect<
    CustomerAccountId | null,
    CustomerAccountAccessError
  >;
  /**
   * Runs `section` holding the account lock on its own connection, after the
   * recheck, with `HeldCustomerAccount` provided. Enter it outside every
   * Workspace transaction; the section's writers open their own.
   *
   * Inside a section that already holds this account, it runs `section`
   * under that hold: no second lock and no second recheck, because the
   * enclosing section's recheck stands for the whole hold.
   *
   * Recheck failures: no matching session or no account fails
   * `unauthenticated`, a deletion marker fails `link-required` with
   * `deletion-requested`, and an unreadable account fails `unavailable`
   * (`account.deletion-state`). The lock's own failure is `unavailable`
   * (`account-link.lock`). The section's failures pass through unchanged.
   */
  readonly withActiveAccount: <A, E, R>(
    accountId: CustomerAccountId,
    section: Effect.Effect<A, E, R>,
    options?: CustomerAccountSectionOptions
  ) => Effect.Effect<
    A,
    E | CustomerAccountAccessError,
    Exclude<R, HeldCustomerAccount>
  >;
  /**
   * Runs `section` for the current session's account inside
   * `withActiveAccount` with the `active` recheck. An anonymous session, or
   * authentication that isn't configured (Better Auth secrets are optional
   * outside production), runs it without a lock and with a null account.
   * Any other session failure fails closed before the section runs.
   */
  readonly withOptionalAccount: <A, E, R>(
    section: OptionalAccountSection<A, E, R>
  ) => Effect.Effect<A, E | CustomerAccountAccessError, R>;
  /**
   * Runs `section` holding the lock of the Dotypos customer `email` names
   * (`WorkspaceLockSections.customerEmail`). Enter it after the account
   * section. The lock's own failure is `unavailable` (`account-link.lock`);
   * the section's failures pass through unchanged.
   */
  readonly withCustomerEmail: <A, E, R>(
    email: string,
    section: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E | CustomerAccountAccessError, R>;
}

export class CustomerAccountSections extends Context.Service<
  CustomerAccountSections,
  ICustomerAccountSections
>()("@deskohub-workspace/account/CustomerAccountSections") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const authentication = yield* CustomerAuthentication;
      const links = yield* CustomerAccountLinkRepository;
      const advisoryLock = yield* WorkspaceDatabaseAdvisoryLock;

      const recheck = (
        accountId: CustomerAccountId,
        recheck: CustomerAccountRecheck
      ): Effect.Effect<
        HeldCustomerAccount["Service"],
        CustomerAccountAccessError
      > =>
        Effect.gen(function* () {
          if (recheck === "session") {
            const session = yield* authentication.currentUser;
            if (session?.accountId !== accountId) {
              return yield* new CustomerAccountAccessError({
                reason: "unauthenticated",
              });
            }
          }
          const activity = yield* links
            .findActivityState(accountId)
            .pipe(
              Effect.mapError(
                mapCustomerAccountFailure("account.deletion-state")
              )
            );
          if (activity.kind === "missing") {
            return yield* new CustomerAccountAccessError({
              reason: "unauthenticated",
            });
          }
          if (recheck !== "present" && activity.deletionRequestedAt != null) {
            return yield* new CustomerAccountAccessError({
              reason: "link-required",
              linkReason: "deletion-requested",
            });
          }
          return { accountId, email: activity.email };
        });

      const currentAccountId = authentication.currentUser.pipe(
        Effect.catchIf(isAuthenticationNotConfigured, () =>
          Effect.succeed(null)
        ),
        Effect.map((session) => session?.accountId ?? null)
      );

      const withActiveAccount: ICustomerAccountSections["withActiveAccount"] = (
        accountId,
        section,
        options
      ) =>
        Effect.flatMap(
          Effect.serviceOption(HeldCustomerAccount),
          (enclosing) => {
            if (
              !options?.passPurchaseOrderId &&
              Option.isSome(enclosing) &&
              enclosing.value.accountId === accountId
            ) {
              return Effect.provideService(
                section,
                HeldCustomerAccount,
                enclosing.value
              );
            }

            const work = recheck(accountId, options?.recheck ?? "session").pipe(
              Effect.flatMap((held) =>
                Effect.provideService(section, HeldCustomerAccount, held)
              )
            );
            if (options?.passPurchaseOrderId)
              return holdAccount(accountId, work, options.passPurchaseOrderId);

            // A combined reservation-capacity section can hold the exact account
            // key already. Authority still needs its recheck on that hold.
            return holdsCustomerAccountSection(accountId).pipe(
              Effect.flatMap((held) =>
                held ? work : holdAccount(accountId, work)
              )
            );
          }
        );

      const holdAccount = <A, E, R>(
        accountId: CustomerAccountId,
        work: Effect.Effect<A, E, R>,
        passPurchaseOrderId?: OrderId
      ): Effect.Effect<A, E | CustomerAccountAccessError, R> =>
        hold(
          passPurchaseOrderId
            ? holdCustomerAccountAndPassPurchase(accountId, passPurchaseOrderId)
            : WorkspaceLockSections.customerAccount(accountId),
          work
        );

      const withCustomerEmail: ICustomerAccountSections["withCustomerEmail"] = (
        email,
        section
      ) => hold(WorkspaceLockSections.customerEmail(email), section);

      /**
       * The lock's own SqlError is the only failure the registry adds. The
       * work's failures cross the lock wrapped, so a SqlError of the work is
       * never taken for the lock's.
       */
      const hold = <A, E, R>(
        lock: ReturnType<typeof WorkspaceLockSections.customerAccount>,
        work: Effect.Effect<A, E, R>
      ): Effect.Effect<A, E | CustomerAccountAccessError, R> =>
        lock(
          work.pipe(Effect.mapError((error) => new SectionFailure({ error })))
        ).pipe(
          Effect.provideService(WorkspaceDatabaseAdvisoryLock, advisoryLock),
          Effect.catchTag("SqlError", (cause) =>
            Effect.fail(customerAccountUnavailable("account-link.lock", cause))
          ),
          Effect.catchTag("CustomerAccountSectionFailure", (failure) =>
            Effect.fail(failure.error)
          )
        );

      const withOptionalAccount: ICustomerAccountSections["withOptionalAccount"] =
        (section) =>
          currentAccountId.pipe(
            Effect.flatMap((accountId) =>
              accountId
                ? withActiveAccount(accountId, section(accountId), {
                    recheck: "active",
                  })
                : section(null)
            )
          );

      return {
        currentAccountId,
        withActiveAccount,
        withCustomerEmail,
        withOptionalAccount,
      } satisfies ICustomerAccountSections;
    })
  );

  /**
   * The sections reading the session through the `CustomerAuthentication`
   * the caller provides.
   */
  static ForProvidedAuthentication = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        CustomerAccountLinkRepository.Live,
        WorkspaceDatabaseAdvisoryLock.Default
      )
    )
  );
}

class SectionFailure<E> extends Data.TaggedError(
  "CustomerAccountSectionFailure"
)<{
  readonly error: E;
}> {}

const isAuthenticationNotConfigured = (error: CustomerAccountAccessError) =>
  error.reason === "not-configured";
