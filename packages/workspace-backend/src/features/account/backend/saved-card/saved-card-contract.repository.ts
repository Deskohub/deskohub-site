import type {
  NexiContractId,
  NexiCustomerReference,
  NexiOrderId,
} from "@deskohub/nexi";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { providerOrderAbandonmentTimeoutMinutes } from "@deskohub/workspace-domain/features/checkout/provider-order-abandonment";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { getCurrentWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import {
  currentInstant,
  plainDateStringSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, asc, count, eq, gt, isNotNull, sql } from "drizzle-orm";
import { Context, Effect, Layer } from "effect";
import {
  WorkspaceDatabase,
  type WorkspaceDatabaseClient,
} from "../../../../db/database.service";
import {
  type CustomerCardContractRow,
  type CustomerCardEnrollmentRow,
  customerCardContracts,
  customerCardEnrollments,
  orders,
  passPurchases,
  paymentAttempts,
  unlimitedAutoRenewalAuthorizations,
} from "../../../../db/schema";
import type { DatabaseQueryError } from "../../../../db/sql-constraint";
import {
  ownedUnlimitedAutoRenewals,
  unlimitedRenewalIntentOpen,
} from "../../../passes/backend/unlimited-auto-renewals";

export type NewSavedCardEnrollment = {
  readonly customerAccountId: CustomerAccountId;
  readonly orderId: NexiOrderId;
  readonly providerCustomerId: NexiCustomerReference;
  readonly providerContractId: NexiContractId;
  readonly securityTokenDigest: string;
  readonly replacement?: { orderId: OrderId; contractId: NexiContractId };
};

export type SavedCardEnrollmentKey = {
  readonly orderId: NexiOrderId;
  readonly customerAccountId: CustomerAccountId;
};

export type SavedCardContractKey = {
  readonly customerAccountId: CustomerAccountId;
  readonly providerContractId: NexiContractId;
};

export type ActiveSavedCardContract = SavedCardContractKey & {
  readonly providerCustomerId: NexiCustomerReference;
  readonly displayCircuit?: string;
  readonly displaySuffix?: string;
};

interface ISavedCardContractRepository {
  readonly activateReplacement: (
    enrollment: CustomerCardEnrollmentRow
  ) => Effect.Effect<NexiContractId | undefined, DatabaseQueryError>;
  readonly renewalContract: (
    accountId: CustomerAccountId,
    orderId: OrderId
  ) => Effect.Effect<NexiContractId | undefined, DatabaseQueryError>;
  readonly hasRenewalContracts: (
    accountId: CustomerAccountId
  ) => Effect.Effect<boolean, DatabaseQueryError>;
  /**
   * How many of the account's enrollments are pending and started within the
   * hosted page's abandonment window.
   */
  readonly countRecentPendingEnrollments: (
    customerAccountId: CustomerAccountId
  ) => Effect.Effect<number, DatabaseQueryError>;
  readonly findEnrollmentByOrderId: (
    orderId: NexiOrderId
  ) => Effect.Effect<CustomerCardEnrollmentRow | null, DatabaseQueryError>;
  /** Oldest attempt first, the contract id breaking ties. */
  readonly listEnrollments: (
    customerAccountId: CustomerAccountId
  ) => Effect.Effect<readonly CustomerCardEnrollmentRow[], DatabaseQueryError>;
  readonly createEnrollment: (
    input: NewSavedCardEnrollment
  ) => Effect.Effect<void, DatabaseQueryError>;
  /** Moves a pending enrollment to its final local state, once. */
  readonly closeEnrollment: (
    input: SavedCardEnrollmentKey & {
      readonly state: "failed" | "cancelled";
      readonly failureCode: string;
    }
  ) => Effect.Effect<void, DatabaseQueryError>;
  /**
   * Confirms an enrollment whatever its local state: a late provider success
   * recovers a cancelled, failed, or superseded row.
   */
  readonly confirmEnrollment: (
    input: SavedCardEnrollmentKey
  ) => Effect.Effect<void, DatabaseQueryError>;
  /**
   * Records a reconciliation attempt, so a bounded oldest-first sweep rotates
   * through the unresolved enrollments without starving one.
   */
  readonly touchEnrollment: (
    input: SavedCardEnrollmentKey
  ) => Effect.Effect<void, DatabaseQueryError>;
  readonly listActiveContracts: (
    customerAccountId: CustomerAccountId
  ) => Effect.Effect<readonly CustomerCardContractRow[], DatabaseQueryError>;
  readonly findContract: (
    input: SavedCardContractKey
  ) => Effect.Effect<CustomerCardContractRow | null, DatabaseQueryError>;
  /**
   * Records a provider-confirmed contract as active. A contract already
   * recorded, active or removed, and a contract id another account holds are
   * left untouched, so a removed card never comes back.
   */
  readonly saveActiveContract: (
    input: ActiveSavedCardContract
  ) => Effect.Effect<void, DatabaseQueryError>;
  readonly markContractRemoved: (
    input: SavedCardContractKey
  ) => Effect.Effect<void, DatabaseQueryError>;
}

const enrollmentKey = (input: SavedCardEnrollmentKey) =>
  and(
    eq(customerCardEnrollments.orderId, input.orderId),
    eq(customerCardEnrollments.customerAccountId, input.customerAccountId)
  );

/**
 * Marks every active saved card of the account removed, in the caller's
 * transaction. Account deletion runs it in the tombstone transaction, after
 * the contracts were deactivated at Nexi.
 */
export const removeSavedCardsForAccount = (
  db: WorkspaceDatabaseClient,
  accountId: CustomerAccountId
) =>
  db
    .update(customerCardContracts)
    .set({ state: "removed", updatedAt: sql`now()` })
    .where(
      and(
        eq(customerCardContracts.customerAccountId, accountId),
        eq(customerCardContracts.state, "active")
      )
    )
    .pipe(Effect.asVoid);

/**
 * Saved-card contracts and enrollments, scoped to their account. Every
 * mutation names the account, so one account never changes another's rows;
 * the order id lookup only resumes a verification, and the caller checks the
 * row's account before acting on it. Enrollments leave `pending` once, except
 * that a late provider success confirms them from any state; contracts move
 * only from `active` to `removed`.
 */
export class SavedCardContractRepository extends Context.Service<
  SavedCardContractRepository,
  ISavedCardContractRepository
>()("@deskohub-workspace/account/SavedCardContractRepository") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const database = yield* WorkspaceDatabase;
      const { db, transaction } = yield* WorkspaceDatabase;
      const renewalContract = Effect.fn(
        "SavedCardContractRepository.renewalContract"
      )(function* (accountId: CustomerAccountId, orderId: OrderId) {
        const query = yield* ownedUnlimitedAutoRenewals(
          accountId,
          orderId
        ).pipe(Effect.provideService(WorkspaceDatabase, database));
        const [row] = yield* query;
        if (
          !row?.providerContractId ||
          row.cancelledAt ||
          row.prepaidSuccessorOrderId
        )
          return undefined;
        if (
          Temporal.PlainDate.compare(
            row.nextRenewalOn,
            getCurrentWorkspaceDate(yield* currentInstant)
          ) <= 0
        )
          return undefined;
        return row.providerContractId;
      });
      const hasRenewalContracts = Effect.fn(
        "SavedCardContractRepository.hasRenewalContracts"
      )(function* (accountId: CustomerAccountId) {
        const [row] = yield* db
          .select({ id: orders.id })
          .from(orders)
          .innerJoin(passPurchases, eq(passPurchases.id, orders.id))
          .innerJoin(paymentAttempts, eq(paymentAttempts.orderId, orders.id))
          .innerJoin(
            unlimitedAutoRenewalAuthorizations,
            eq(
              unlimitedAutoRenewalAuthorizations.paymentAttemptId,
              paymentAttempts.id
            )
          )
          .where(
            and(
              eq(passPurchases.buyerAccountId, accountId),
              isNotNull(unlimitedAutoRenewalAuthorizations.providerContractId)
            )
          )
          .limit(1);
        return Boolean(row);
      });

      const countRecentPendingEnrollments = Effect.fn(
        "SavedCardContractRepository.countRecentPendingEnrollments"
      )(function* (customerAccountId: CustomerAccountId) {
        const [row] = yield* db
          .select({ pending: count() })
          .from(customerCardEnrollments)
          .where(
            and(
              eq(customerCardEnrollments.customerAccountId, customerAccountId),
              eq(customerCardEnrollments.state, "pending"),
              gt(
                customerCardEnrollments.createdAt,
                sql`now() - make_interval(mins => ${providerOrderAbandonmentTimeoutMinutes})`
              )
            )
          );
        return row?.pending ?? 0;
      });

      const findEnrollmentByOrderId = Effect.fn(
        "SavedCardContractRepository.findEnrollmentByOrderId"
      )(function* (orderId: NexiOrderId) {
        const [row] = yield* db
          .select()
          .from(customerCardEnrollments)
          .where(eq(customerCardEnrollments.orderId, orderId))
          .limit(1);
        return row ?? null;
      });

      const listEnrollments = Effect.fn(
        "SavedCardContractRepository.listEnrollments"
      )((customerAccountId: CustomerAccountId) =>
        db
          .select()
          .from(customerCardEnrollments)
          .where(
            eq(customerCardEnrollments.customerAccountId, customerAccountId)
          )
          .orderBy(
            asc(customerCardEnrollments.updatedAt),
            asc(customerCardEnrollments.providerContractId)
          )
      );

      const createEnrollment = Effect.fn(
        "SavedCardContractRepository.createEnrollment"
      )(({ replacement, ...input }: NewSavedCardEnrollment) =>
        transaction(
          Effect.gen(function* () {
            yield* db
              .insert(customerCardEnrollments)
              .values({ ...input, state: "pending" });
            if (replacement) {
              const owned = yield* ownedUnlimitedAutoRenewals(
                input.customerAccountId,
                replacement.orderId
              ).pipe(Effect.provideService(WorkspaceDatabase, database));
              const [target] = yield* owned;
              if (!target) return;
              yield* db
                .update(unlimitedAutoRenewalAuthorizations)
                .set({ latestCardOrderId: input.orderId })
                .where(
                  and(
                    eq(
                      unlimitedAutoRenewalAuthorizations.providerContractId,
                      replacement.contractId
                    ),
                    eq(
                      unlimitedAutoRenewalAuthorizations.paymentAttemptId,
                      target.paymentAttemptId
                    ),
                    unlimitedRenewalIntentOpen
                  )
                );
            }
          })
        )
      );

      const closeEnrollment = Effect.fn(
        "SavedCardContractRepository.closeEnrollment"
      )(
        (
          input: SavedCardEnrollmentKey & {
            readonly state: "failed" | "cancelled";
            readonly failureCode: string;
          }
        ) =>
          db
            .update(customerCardEnrollments)
            .set({
              state: input.state,
              failureCode: input.failureCode,
              updatedAt: sql`now()`,
            })
            .where(
              and(
                enrollmentKey(input),
                eq(customerCardEnrollments.state, "pending")
              )
            )
            .pipe(Effect.asVoid)
      );

      const confirmEnrollment = Effect.fn(
        "SavedCardContractRepository.confirmEnrollment"
      )((input: SavedCardEnrollmentKey) =>
        db
          .update(customerCardEnrollments)
          .set({ state: "confirmed", failureCode: null, updatedAt: sql`now()` })
          .where(enrollmentKey(input))
          .pipe(Effect.asVoid)
      );

      // Only the latest hosted page may switch a still-open mandate. The
      // account section serializes this with cancellation and deletion.
      const activateReplacement = Effect.fn(
        "SavedCardContractRepository.activateReplacement"
      )((enrollment: CustomerCardEnrollmentRow) =>
        transaction(
          Effect.gen(function* () {
            const query = yield* ownedUnlimitedAutoRenewals(
              enrollment.customerAccountId
            ).pipe(Effect.provideService(WorkspaceDatabase, database));
            const current = (yield* query).find(
              (row) => row.latestCardOrderId === enrollment.orderId
            );
            if (
              !current?.providerContractId ||
              current.providerContractId === enrollment.providerContractId ||
              enrollment.state !== "pending"
            )
              return undefined;
            const [changed] = yield* db
              .update(unlimitedAutoRenewalAuthorizations)
              .set({
                providerContractId: enrollment.providerContractId,
              })
              .where(
                and(
                  eq(
                    unlimitedAutoRenewalAuthorizations.paymentAttemptId,
                    current.paymentAttemptId
                  ),
                  eq(
                    unlimitedAutoRenewalAuthorizations.providerContractId,
                    current.providerContractId
                  ),
                  eq(
                    unlimitedAutoRenewalAuthorizations.latestCardOrderId,
                    enrollment.orderId
                  ),
                  gt(
                    unlimitedAutoRenewalAuthorizations.nextRenewalOn,
                    plainDateStringSchema.make(
                      getCurrentWorkspaceDate(yield* currentInstant).toString()
                    )
                  ),
                  unlimitedRenewalIntentOpen
                )
              )
              .returning({
                id: unlimitedAutoRenewalAuthorizations.paymentAttemptId,
              });
            if (!changed) return undefined;
            yield* confirmEnrollment(enrollment);
            return current.providerContractId;
          })
        )
      );

      const touchEnrollment = Effect.fn(
        "SavedCardContractRepository.touchEnrollment"
      )((input: SavedCardEnrollmentKey) =>
        db
          .update(customerCardEnrollments)
          .set({ updatedAt: sql`now()` })
          .where(enrollmentKey(input))
          .pipe(Effect.asVoid)
      );

      const listActiveContracts = Effect.fn(
        "SavedCardContractRepository.listActiveContracts"
      )((customerAccountId: CustomerAccountId) =>
        db
          .select()
          .from(customerCardContracts)
          .where(
            and(
              eq(customerCardContracts.customerAccountId, customerAccountId),
              eq(customerCardContracts.state, "active")
            )
          )
          .orderBy(asc(customerCardContracts.providerContractId))
      );

      const contractKey = (input: SavedCardContractKey) =>
        and(
          eq(customerCardContracts.customerAccountId, input.customerAccountId),
          eq(customerCardContracts.providerContractId, input.providerContractId)
        );

      const findContract = Effect.fn(
        "SavedCardContractRepository.findContract"
      )(function* (input: SavedCardContractKey) {
        const [row] = yield* db
          .select()
          .from(customerCardContracts)
          .where(contractKey(input))
          .limit(1);
        return row ?? null;
      });

      const saveActiveContract = Effect.fn(
        "SavedCardContractRepository.saveActiveContract"
      )((input: ActiveSavedCardContract) => {
        const display = {
          displayCircuit: input.displayCircuit ?? null,
          displaySuffix: input.displaySuffix ?? null,
        };
        return db
          .insert(customerCardContracts)
          .values({
            customerAccountId: input.customerAccountId,
            providerCustomerId: input.providerCustomerId,
            providerContractId: input.providerContractId,
            state: "active",
            ...display,
          })
          .onConflictDoNothing({
            target: customerCardContracts.providerContractId,
          })
          .pipe(Effect.asVoid);
      });

      const markContractRemoved = Effect.fn(
        "SavedCardContractRepository.markContractRemoved"
      )((input: SavedCardContractKey) =>
        db
          .update(customerCardContracts)
          .set({ state: "removed", updatedAt: sql`now()` })
          .where(
            and(contractKey(input), eq(customerCardContracts.state, "active"))
          )
          .pipe(Effect.asVoid)
      );

      return {
        activateReplacement,
        renewalContract,
        hasRenewalContracts,
        countRecentPendingEnrollments,
        findEnrollmentByOrderId,
        listEnrollments,
        createEnrollment,
        closeEnrollment,
        confirmEnrollment,
        touchEnrollment,
        listActiveContracts,
        findContract,
        saveActiveContract,
        markContractRemoved,
      } satisfies ISavedCardContractRepository;
    })
  );

  /** The repository over the Workspace database. */
  static Live = this.Default.pipe(Layer.provide(WorkspaceDatabase.Default));
}
