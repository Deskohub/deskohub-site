import type { DotyposCustomerId } from "@deskohub/dotypos";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Effect, Layer, Option } from "effect";
import type { SqlError } from "effect/sql";
import { WorkspaceDatabase } from "../../../db/database.service";
import { customerAccounts } from "../../../db/schema";
import { authUser } from "../../../db/schema/auth";
import { findViolatedConstraint } from "../../../db/sql-constraint";
import { recordCustomerEvent } from "../../../shared/backend/customer-events/customer-event-outbox";
import {
  insertReferralSignupIntent,
  type ReferralSignupIntent,
} from "../../referrals/signup-intent.repository";

/**
 * `created` is true only for the claim that recorded the link; a claim that
 * found this account already linked reports false with the account's own
 * customer. `claimed` means another live account holds the customer.
 */
export type CustomerAccountLinkClaim =
  | {
      readonly kind: "linked";
      readonly customerId: DotyposCustomerId;
      readonly created: boolean;
    }
  | { readonly kind: "claimed" };

/** A durable attempt to create or reactivate an account's Dotypos customer. */
export type PendingProvisioning = {
  readonly id: string;
  readonly customerId: DotyposCustomerId | null;
};

/**
 * Authoritative account activity facts read from the auth schema. A missing
 * auth row means the identity no longer exists, so it is never conflated with
 * an active account that simply has no deletion marker. `email` is the
 * account's immutable login email.
 */
export type CustomerAccountActivityState =
  | { readonly kind: "missing" }
  | {
      readonly kind: "active";
      readonly email: string;
      readonly deletionRequestedAt: Date | null;
    };

export type CustomerAccountLinkError =
  | EffectDrizzleQueryError
  | SqlError.SqlError;

interface ICustomerAccountLinkRepository {
  readonly find: (
    accountId: CustomerAccountId
  ) => Effect.Effect<DotyposCustomerId | null, CustomerAccountLinkError>;
  readonly pending: (
    accountId: CustomerAccountId
  ) => Effect.Effect<PendingProvisioning | null, CustomerAccountLinkError>;
  /** Reserves a provisioning intent or binds a known customer to that intent. */
  readonly reserve: (
    accountId: CustomerAccountId,
    intent: PendingProvisioning
  ) => Effect.Effect<boolean, CustomerAccountLinkError>;
  readonly hasPendingProvisioning: (
    ids: readonly string[]
  ) => Effect.Effect<boolean, CustomerAccountLinkError>;
  /**
   * Clears exactly this intent, and only once its provider write can no longer
   * take effect: a create Dotypos rejected, or a reservation confirmed expired.
   */
  readonly cancelProvisioning: (
    accountId: CustomerAccountId,
    intent: PendingProvisioning
  ) => Effect.Effect<void, CustomerAccountLinkError>;
  /**
   * A signup referral is written in the link's transaction and only when this
   * claim creates the link, so it belongs to exactly one completion.
   */
  readonly claim: (
    accountId: CustomerAccountId,
    customerId: DotyposCustomerId,
    signupReferral?: ReferralSignupIntent,
    provisioningId?: string
  ) => Effect.Effect<CustomerAccountLinkClaim, CustomerAccountLinkError>;
  readonly findActivityState: (
    accountId: CustomerAccountId
  ) => Effect.Effect<CustomerAccountActivityState, CustomerAccountLinkError>;
  readonly markDeletionRequested: (
    accountId: CustomerAccountId,
    requestedAt: Date
  ) => Effect.Effect<void, CustomerAccountLinkError>;
}

export class CustomerAccountLinkRepository extends Context.Service<
  CustomerAccountLinkRepository,
  ICustomerAccountLinkRepository
>()("@deskohub-workspace/account/CustomerAccountLinkRepository") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db, transaction } = yield* WorkspaceDatabase;

      const find = Effect.fn("CustomerAccountLinkRepository.find")(function* (
        accountId: CustomerAccountId
      ) {
        const [account] = yield* db
          .select({ customerId: customerAccounts.dotyposCustomerId })
          .from(customerAccounts)
          .where(eq(customerAccounts.id, accountId))
          .limit(1);
        return account?.customerId ?? null;
      });

      const pending = Effect.fn("CustomerAccountLinkRepository.pending")(
        function* (accountId: CustomerAccountId) {
          const [account] = yield* db
            .select({
              id: customerAccounts.provisioningId,
              customerId: customerAccounts.pendingDotyposCustomerId,
            })
            .from(customerAccounts)
            .where(eq(customerAccounts.id, accountId))
            .limit(1);
          return account?.id
            ? ({
                id: account.id,
                customerId: account.customerId ?? null,
              } satisfies PendingProvisioning)
            : null;
        }
      );

      const hasPendingProvisioning = Effect.fn(
        "CustomerAccountLinkRepository.hasPendingProvisioning"
      )(function* (ids: readonly string[]) {
        if (ids.length === 0) return false;
        const [account] = yield* db
          .select({ id: customerAccounts.id })
          .from(customerAccounts)
          .where(inArray(customerAccounts.provisioningId, [...ids]))
          .limit(1);
        return account !== undefined;
      });

      const reserve = Effect.fn("CustomerAccountLinkRepository.reserve")(
        function* (accountId: CustomerAccountId, intent: PendingProvisioning) {
          return yield* transaction(
            db
              .update(customerAccounts)
              .set({
                provisioningId: intent.id,
                pendingDotyposCustomerId: intent.customerId,
              })
              .where(
                and(
                  eq(customerAccounts.id, accountId),
                  isNull(customerAccounts.deletedAt),
                  isNull(customerAccounts.dotyposCustomerId),
                  // Each field can only go from empty to its intended value.
                  or(
                    isNull(customerAccounts.provisioningId),
                    eq(customerAccounts.provisioningId, intent.id)
                  ),
                  or(
                    isNull(customerAccounts.pendingDotyposCustomerId),
                    intent.customerId === null
                      ? undefined
                      : eq(
                          customerAccounts.pendingDotyposCustomerId,
                          intent.customerId
                        )
                  )
                )
              )
              .returning({ id: customerAccounts.id })
              .pipe(Effect.map((rows) => rows.length > 0))
          ).pipe(
            Effect.catchIf(isUniqueCustomerReservation, () =>
              Effect.succeed(false)
            )
          );
        }
      );

      const cancelProvisioning = Effect.fn(
        "CustomerAccountLinkRepository.cancelProvisioning"
      )((accountId: CustomerAccountId, intent: PendingProvisioning) =>
        db
          .update(customerAccounts)
          .set({ provisioningId: null, pendingDotyposCustomerId: null })
          .where(
            and(
              eq(customerAccounts.id, accountId),
              eq(customerAccounts.provisioningId, intent.id),
              intent.customerId === null
                ? isNull(customerAccounts.pendingDotyposCustomerId)
                : eq(
                    customerAccounts.pendingDotyposCustomerId,
                    intent.customerId
                  ),
              isNull(customerAccounts.deletedAt)
            )
          )
          .pipe(Effect.asVoid)
      );

      const performClaim = Effect.fn("CustomerAccountLinkRepository.claim")(
        function* (
          accountId: CustomerAccountId,
          customerId: DotyposCustomerId,
          signupReferral: ReferralSignupIntent | undefined,
          provisioningId: string | undefined
        ) {
          const settled = yield* transaction(
            Effect.gen(function* () {
              // Only a live account without a customer takes one; the
              // unique customer index rejects a customer another account
              // holds, and a concurrent claim of the same account waits on
              // the row and then finds it linked.
              const [link] = yield* db
                .update(customerAccounts)
                .set({
                  dotyposCustomerId: customerId,
                  provisioningId: null,
                  pendingDotyposCustomerId: null,
                })
                .where(
                  and(
                    eq(customerAccounts.id, accountId),
                    isNull(customerAccounts.dotyposCustomerId),
                    isNull(customerAccounts.deletedAt),
                    provisioningId === undefined
                      ? and(
                          isNull(customerAccounts.provisioningId),
                          isNull(customerAccounts.pendingDotyposCustomerId)
                        )
                      : and(
                          eq(customerAccounts.provisioningId, provisioningId),
                          eq(
                            customerAccounts.pendingDotyposCustomerId,
                            customerId
                          )
                        )
                  )
                )
                .returning({
                  createdAt: customerAccounts.createdAt,
                  legacy: customerAccounts.legacy,
                });
              if (!link) return undefined;
              if (signupReferral) {
                yield* insertReferralSignupIntent(accountId, signupReferral);
              }
              // The first link gives the account a mailable Dotypos
              // customer, so the account counts as created at its creation
              // instant. An existing customer's account was never created
              // here (D37), so its first link records nothing.
              if (!link.legacy) {
                yield* recordCustomerEvent({
                  kind: "account-created",
                  occurredAt: link.createdAt,
                  dotyposCustomerId: customerId,
                  customerAccountId: accountId,
                });
              }
              return {
                kind: "linked",
                customerId,
                created: true,
              } as const;
            })
          ).pipe(
            Effect.catchIf(isUniqueCustomerReservation, () =>
              Effect.succeed(undefined)
            )
          );
          if (settled) return settled;

          const racedLink = yield* find(accountId);
          return racedLink
            ? ({
                kind: "linked",
                customerId: racedLink,
                created: false,
              } as const)
            : ({ kind: "claimed" } as const);
        }
      );

      const claim: ICustomerAccountLinkRepository["claim"] = (
        accountId,
        customerId,
        signupReferral,
        provisioningId
      ) =>
        performClaim(
          accountId,
          customerId,
          signupReferral,
          provisioningId
        ).pipe(
          Effect.tap(() => Effect.logDebug("Account link claim completed"))
        );

      const findActivityState = Effect.fn(
        "CustomerAccountLinkRepository.findActivityState"
      )(function* (accountId: CustomerAccountId) {
        const [row] = yield* db
          .select({
            email: authUser.email,
            deletionRequestedAt: authUser.deletionRequestedAt,
          })
          .from(authUser)
          .where(eq(authUser.id, accountId))
          .limit(1);
        if (!row) return { kind: "missing" } as const;
        return {
          kind: "active",
          email: row.email,
          deletionRequestedAt: row.deletionRequestedAt ?? null,
        } as const;
      });

      const markDeletionRequested = Effect.fn(
        "CustomerAccountLinkRepository.markDeletionRequested"
      )((accountId: CustomerAccountId, requestedAt: Date) =>
        db
          .update(authUser)
          .set({ deletionRequestedAt: requestedAt })
          .where(eq(authUser.id, accountId))
          .pipe(Effect.asVoid)
      );

      return {
        cancelProvisioning,
        claim,
        find,
        hasPendingProvisioning,
        findActivityState,
        pending,
        reserve,
        markDeletionRequested,
      } satisfies ICustomerAccountLinkRepository;
    })
  );

  /** The repository over the Workspace database. */
  static Live = this.Default.pipe(Layer.provide(WorkspaceDatabase.Default));
}

/** The claimed customer is already another account's. */
const isUniqueCustomerReservation = (error: CustomerAccountLinkError) =>
  findViolatedConstraint(error).pipe(
    Option.exists(
      (constraint) =>
        constraint === "customer_accounts_dotypos_customer_unique_idx" ||
        constraint === "customer_accounts_provisioning_customer_unique_idx" ||
        constraint === "customer_accounts_provisioning_id_unique_idx"
    )
  );
