import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { endedUnpaidPaymentStates } from "@deskohub/workspace-domain/features/order/order";
import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  and,
  asc,
  eq,
  exists,
  getColumnTable,
  gt,
  inArray,
  isNull,
  notExists,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { Effect } from "effect";
import {
  WorkspaceDatabase,
  type WorkspaceDatabaseClient,
} from "../../../../db/database.service";
import {
  accountAnalyticsConsentDecisions,
  accountRoleGrants,
  administrationActions,
  administratorAssistantConnections,
  cliAuthenticationRequests,
  cliSessions,
  contractWithdrawals,
  customerAccounts,
  customerCardContracts,
  customerCardEnrollments,
  customerEvents,
  emailCampaignAutomationVersionProvenance,
  entryPackGiftInvitations,
  fioPaymentSettlements,
  invoiceArchives,
  invoiceCancellations,
  invoicePreviews,
  manualInvoiceActors,
  orders,
  passAdministrationChanges,
  passPurchases,
  paymentAttempts,
  referralSignupIntents,
  reservationInvitees,
  reviewAccountHolds,
  standaloneAccessCodeAttemptEvents,
  unlimitedPassSupersessions,
  unlimitedRenewalAgreements,
  workspaceReservations,
} from "../../../../db/schema";
import {
  authAccount,
  authOauthAccessToken,
  authOauthClient,
  authOauthConsent,
  authOauthRefreshToken,
  authPasskey,
  authSession,
  authUser,
} from "../../../../db/schema/auth";

/**
 * How long a gift stays untouched after its pass ended and its last payment
 * activity. The provider reports a late payment within minutes or hours.
 */
const latePaymentAllowance = { hours: 30 * 24 } as const;

/** How many logins one daily run removes at most. */
export const unusedGiftLoginBatchSize = 25;

/**
 * Every column that references a login or its customer account, apart from
 * the held passes, which are judged one by one. A login that any of them
 * names was used or has records, so it stays. A test compares the list with
 * the database's foreign keys: a new reference joins it.
 */
export const accountRecordColumns = [
  authSession.userId,
  authAccount.userId,
  authPasskey.userId,
  authOauthClient.userId,
  authOauthConsent.userId,
  authOauthAccessToken.userId,
  authOauthRefreshToken.userId,
  accountAnalyticsConsentDecisions.accountId,
  accountRoleGrants.accountId,
  accountRoleGrants.grantedByAccountId,
  administrationActions.actorAccountId,
  administratorAssistantConnections.approvedByAccountId,
  cliAuthenticationRequests.approvedByAccountId,
  cliSessions.approvedByAccountId,
  contractWithdrawals.customerAccountId,
  customerCardContracts.customerAccountId,
  customerCardEnrollments.customerAccountId,
  customerEvents.customerAccountId,
  emailCampaignAutomationVersionProvenance.activatedByAccountId,
  entryPackGiftInvitations.holderAccountId,
  invoiceArchives.actorAccountId,
  invoiceCancellations.actorAccountId,
  invoicePreviews.administratorAccountId,
  manualInvoiceActors.actorAccountId,
  passAdministrationChanges.actorAccountId,
  passPurchases.buyerAccountId,
  referralSignupIntents.customerAccountId,
  reservationInvitees.customerAccountId,
  reviewAccountHolds.accountId,
  standaloneAccessCodeAttemptEvents.actorAccountId,
  unlimitedPassSupersessions.buyerAccountId,
  unlimitedRenewalAgreements.accountId,
  workspaceReservations.authorAccountId,
] as const;

/** The outer pass row is a gift that ended unpaid and can't be paid any more. */
const giftEndedUnpaid = (
  db: WorkspaceDatabaseClient,
  now: Temporal.Instant
) => {
  const settledBefore = now.subtract(latePaymentAllowance);
  const endedBy = plainDateStringSchema.make(
    getWorkspaceDate(settledBefore).toString()
  );
  return and(
    inArray(passPurchases.status, ["pending_payment", "void"]),
    isNull(passPurchases.giftIssuedAt),
    isNull(passPurchases.giftClaimedAt),
    // The buyer can pay for the pass until it ends.
    sql`${passPurchases.validUntil} <= ${endedBy}`,
    exists(
      db
        .select({ id: orders.id })
        .from(orders)
        .where(
          and(
            eq(orders.id, passPurchases.id),
            inArray(orders.paymentState, [
              "not_started",
              ...endedUnpaidPaymentStates,
            ]),
            isNull(orders.paidAt),
            sql`${orders.updatedAt} <= ${settledBefore.toString()}::timestamptz`
          )
        )
    ),
    notExists(
      db
        .select({ id: paymentAttempts.id })
        .from(paymentAttempts)
        .where(
          and(
            eq(paymentAttempts.orderId, passPurchases.id),
            or(
              notInArray(paymentAttempts.state, [...endedUnpaidPaymentStates]),
              gt(paymentAttempts.updatedAt, settledBefore)
            )
          )
        )
    ),
    // Any bank transfer matched to the order is money the buyer sent.
    notExists(
      db
        .select({ id: fioPaymentSettlements.id })
        .from(fioPaymentSettlements)
        .where(eq(fioPaymentSettlements.orderId, passPurchases.id))
    ),
    // An Unlimited pass's days are released first.
    notExists(
      db
        .select({ id: workspaceReservations.id })
        .from(workspaceReservations)
        .where(
          and(
            eq(workspaceReservations.passId, passPurchases.id),
            notInArray(workspaceReservations.reservationState, [
              "cancelled",
              "hold_expired",
            ])
          )
        )
    )
  );
};

/**
 * The outer customer account has a login that a gift purchase provisioned,
 * that nobody ever signed in to, and that nothing needs: no records of its
 * own, and only gifts that ended unpaid.
 */
const hasUnusedGiftLogin = (
  db: WorkspaceDatabaseClient,
  now: Temporal.Instant
) => {
  const held = eq(passPurchases.holderAccountId, customerAccounts.id);
  return and(
    isNull(customerAccounts.deletedAt),
    isNull(customerAccounts.dotyposCustomerId),
    isNull(customerAccounts.provisioningId),
    eq(customerAccounts.legacy, false),
    eq(customerAccounts.review, false),
    exists(
      db
        .select({ id: authUser.id })
        .from(authUser)
        .where(
          and(
            eq(authUser.id, customerAccounts.id),
            eq(authUser.emailVerified, false),
            isNull(authUser.deletionRequestedAt)
          )
        )
    ),
    ...accountRecordColumns.map((column) =>
      notExists(
        db
          .select({ found: sql`1` })
          .from(getColumnTable(column))
          .where(eq(column, customerAccounts.id))
      )
    ),
    // A pass change names its holders inside the change itself.
    notExists(
      db
        .select({ id: passAdministrationChanges.requestId })
        .from(passAdministrationChanges)
        .where(
          sql`${customerAccounts.id} in (
            ${passAdministrationChanges.change}->>'holderAccountId',
            ${passAdministrationChanges.change}->>'expectedHolderAccountId')`
        )
    ),
    exists(db.select({ id: passPurchases.id }).from(passPurchases).where(held)),
    notExists(
      db
        .select({ id: passPurchases.id })
        .from(passPurchases)
        .where(and(held, sql`(${giftEndedUnpaid(db, now)}) is not true`))
    )
  );
};

/**
 * Removes one login if it is still unused. The locks follow the payment
 * path's order, the orders and then the account, so a late payment, a new
 * gift, a first sign-in or another run either commits first and is seen by
 * the recheck, or waits for this transaction. The account stays as a
 * tombstone, which the unpaid purchases keep naming.
 */
const removeIfUnused = Effect.fn("AuthCleanup.removeUnusedGiftLogin")(
  function* (accountId: CustomerAccountId, now: Temporal.Instant) {
    const { db, transaction } = yield* WorkspaceDatabase;
    return yield* transaction(
      Effect.gen(function* () {
        yield* db
          .select({ id: orders.id })
          .from(orders)
          .innerJoin(passPurchases, eq(passPurchases.id, orders.id))
          .where(eq(passPurchases.holderAccountId, accountId))
          .orderBy(asc(orders.id))
          .for("update", { of: orders });
        yield* db
          .select({ id: customerAccounts.id })
          .from(customerAccounts)
          .where(eq(customerAccounts.id, accountId))
          .for("update");
        yield* db
          .select({ id: authUser.id })
          .from(authUser)
          .where(eq(authUser.id, accountId))
          .for("update");
        const [account] = yield* db
          .update(customerAccounts)
          .set({ deletedAt: now })
          .where(
            and(eq(customerAccounts.id, accountId), hasUnusedGiftLogin(db, now))
          )
          .returning({ id: customerAccounts.id });
        if (!account) return false;
        yield* db.delete(authUser).where(eq(authUser.id, accountId));
        return true;
      })
    );
  }
);

/**
 * Removes the logins that unpaid gifts left for people who never signed in,
 * oldest first and at most `unusedGiftLoginBatchSize` per run. Returns how
 * many it removed.
 *
 * It doesn't run account deletion, which expires the Dotypos customer and
 * clears cards, the avatar and the PostHog person. A login that never signed
 * in has none of them, and anything linked keeps the login here.
 */
export const removeUnusedGiftLogins = Effect.fn(
  "AuthCleanup.removeUnusedGiftLogins"
)(function* (now: Temporal.Instant) {
  const { db } = yield* WorkspaceDatabase;
  const candidates = yield* db
    .select({ id: customerAccounts.id })
    .from(customerAccounts)
    .where(hasUnusedGiftLogin(db, now))
    .orderBy(asc(customerAccounts.createdAt), asc(customerAccounts.id))
    .limit(unusedGiftLoginBatchSize);
  const removed = yield* Effect.forEach(candidates, ({ id }) =>
    removeIfUnused(id, now)
  );
  return removed.filter(Boolean).length;
});
