import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { and, eq, isNull, lt, notExists, type SQL, sql } from "drizzle-orm";
import { Context, Effect, Layer } from "effect";
import {
  WorkspaceDatabase,
  type WorkspaceDatabaseClient,
} from "../../../db/database.service";
import { customerAccounts } from "../../../db/schema";
import { authUser } from "../../../db/schema/auth";
import type { DatabaseQueryError } from "../../../db/sql-constraint";
import { endRenewalsForAccount } from "../../passes/backend/unlimited-auto-renewal-ledger";
import { recordPersonAnonymisation } from "./person-anonymisation-requests.repository";
import { removeSavedCardsForAccount } from "./saved-card/saved-card-contract.repository";

/**
 * Marks live accounts whose login is gone and that have no pending provider
 * provisioning, freeing their Dotypos customers once they are a day old at
 * `now`. A sign-up commits its account before Better Auth inserts the login,
 * and account deletion keeps the identity while a provider write is pending.
 * Returns how many it marked.
 */
export const tombstoneOrphanedAccounts = Effect.fn(function* (
  db: WorkspaceDatabaseClient,
  now: SQL
) {
  const rows = yield* db
    .update(customerAccounts)
    .set({
      deletedAt: sql`now()`,
      dotyposCustomerId: null,
      provisioningId: null,
      pendingDotyposCustomerId: null,
    })
    .where(
      and(
        isNull(customerAccounts.deletedAt),
        isNull(customerAccounts.provisioningId),
        lt(customerAccounts.createdAt, sql`${now} - interval '1 day'`),
        notExists(
          db
            .select({ id: authUser.id })
            .from(authUser)
            .where(eq(authUser.id, customerAccounts.id))
        )
      )
    )
    .returning({ id: customerAccounts.id });
  return rows.length;
});

interface ICustomerAccountRepository {
  /**
   * Leaves the deleted account's tombstone, creating the record when the
   * account never had one, so the records it authored outlive the identity
   * that Better Auth removes next. A repeated deletion keeps the first
   * deletion instant. The tombstone gives up its Dotypos customer, so another
   * account can claim it. Its open unlimited auto-renewals end and its
   * saved cards, already deactivated at Nexi, are marked removed in the same
   * transaction, which also records that its PostHog person is to be deleted.
   * Run it under the account lock.
   */
  readonly tombstone: (
    accountId: CustomerAccountId,
    deletedAt: Temporal.Instant
  ) => Effect.Effect<void, DatabaseQueryError>;
}

/** The lifecycle of the durable Workspace customer account. */
export class CustomerAccountRepository extends Context.Service<
  CustomerAccountRepository,
  ICustomerAccountRepository
>()("@deskohub-workspace/account/CustomerAccountRepository") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db, transaction } = yield* WorkspaceDatabase;

      const tombstone = Effect.fn("CustomerAccountRepository.tombstone")(
        (accountId: CustomerAccountId, deletedAt: Temporal.Instant) =>
          transaction(
            Effect.gen(function* () {
              yield* db
                .insert(customerAccounts)
                .values({ id: accountId, deletedAt })
                .onConflictDoUpdate({
                  target: customerAccounts.id,
                  set: {
                    deletedAt: sql`coalesce(${customerAccounts.deletedAt}, excluded.deleted_at)`,
                    dotyposCustomerId: null,
                    provisioningId: null,
                    pendingDotyposCustomerId: null,
                  },
                });
              yield* endRenewalsForAccount(db, accountId, deletedAt);
              yield* removeSavedCardsForAccount(db, accountId);
              yield* recordPersonAnonymisation(accountId, deletedAt);
            })
          )
      );

      return { tombstone } satisfies ICustomerAccountRepository;
    })
  );

  /** The repository over the Workspace database. */
  static Live = this.Default.pipe(Layer.provide(WorkspaceDatabase.Default));
}
