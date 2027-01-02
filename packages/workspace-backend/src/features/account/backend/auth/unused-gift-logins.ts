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
  lte,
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
  invoicePartialCredits,
  invoicePayments,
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
 * How long a login stays after the last thing that could need it: the end of
 * an unpaid gift's pass, its last payment activity, or the failure of a staff
 * change. The provider reports a late payment within minutes or hours.
 */
const settledAllowance = { hours: 30 * 24 } as const;

/**
 * How far a login's creation can lie from the staff change that created it.
 * One transaction records both, but the change's time can be read before the
 * recipient's Dotypos customer and the free places are.
 */
const creationAllowance = "10 minutes";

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
  invoicePartialCredits.actorAccountId,
  invoicePayments.actorAccountId,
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

/** The outer pass row has no day left whose booking could still be released. */
const hasReleasedDays = (db: WorkspaceDatabaseClient) =>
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
  );

/** The outer pass row is a gift that ended unpaid and can't be paid any more. */
const giftEndedUnpaid = (
  db: WorkspaceDatabaseClient,
  settledBefore: Temporal.Instant
) => {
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
    hasReleasedDays(db)
  );
};

/** The staff change failed for good. One that can be retried hasn't failed. */
const changeFailed = (settledBefore: Temporal.Instant) =>
  lte(passAdministrationChanges.failedAt, settledBefore);

/**
 * The outer pass row is a staff grant that was accepted and then failed in
 * Dotypos. Its order stays complimentary, and nothing makes the pass valid.
 */
const grantFailed = (
  db: WorkspaceDatabaseClient,
  settledBefore: Temporal.Instant
) =>
  and(
    eq(passPurchases.status, "void"),
    isNull(passPurchases.giftIssuedAt),
    isNull(passPurchases.giftClaimedAt),
    exists(
      db
        .select({ id: orders.id })
        .from(orders)
        .where(
          and(
            eq(orders.id, passPurchases.id),
            eq(orders.paymentState, "complimentary"),
            eq(orders.fulfillmentState, "failed")
          )
        )
    ),
    exists(
      db
        .select({ id: passAdministrationChanges.requestId })
        .from(passAdministrationChanges)
        .where(
          and(
            eq(passAdministrationChanges.passId, passPurchases.id),
            sql`${passAdministrationChanges.change}->>'_tag' = 'grant'`,
            changeFailed(settledBefore)
          )
        )
    ),
    hasReleasedDays(db)
  );

/**
 * The outer customer account has a login that a gift purchase, a staff grant
 * or a reassignment provisioned, that nobody ever signed in to, and that
 * nothing needs: no records of its own, only passes that ended unpaid or were
 * never granted, and only changes that failed to make it a holder.
 */
const hasUnusedGiftLogin = (
  db: WorkspaceDatabaseClient,
  now: Temporal.Instant
) => {
  const settledBefore = now.subtract(settledAllowance);
  const held = eq(passPurchases.holderAccountId, customerAccounts.id);
  const { change, failedAt, requestedAt } = passAdministrationChanges;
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
    // A pass change names its holders inside the change itself. The former
    // holder had the pass, so only a failed new one is left unused.
    notExists(
      db
        .select({ id: passAdministrationChanges.requestId })
        .from(passAdministrationChanges)
        .where(
          or(
            sql`${change}->>'expectedHolderAccountId' = ${customerAccounts.id}`,
            and(
              sql`${change}->>'holderAccountId' = ${customerAccounts.id}`,
              or(isNull(failedAt), gt(failedAt, settledBefore))
            )
          )
        )
    ),
    // What provisioned the login. A failed change can also name one that was
    // there before, which stays.
    or(
      exists(
        db
          .select({ id: passPurchases.id })
          .from(passPurchases)
          .where(and(held, giftEndedUnpaid(db, settledBefore)))
      ),
      exists(
        db
          .select({ id: passAdministrationChanges.requestId })
          .from(passAdministrationChanges)
          .where(
            and(
              sql`${change}->>'holderAccountId' = ${customerAccounts.id}`,
              changeFailed(settledBefore),
              sql`${customerAccounts.createdAt} between
                ${requestedAt} - ${creationAllowance}::interval
                and ${requestedAt} + ${creationAllowance}::interval`
            )
          )
      )
    ),
    notExists(
      db
        .select({ id: passPurchases.id })
        .from(passPurchases)
        .where(
          and(
            held,
            sql`(${or(
              giftEndedUnpaid(db, settledBefore),
              grantFailed(db, settledBefore)
            )}) is not true`
          )
        )
    )
  );
};

/**
 * Removes one login if it is still unused. The locks follow the payment
 * path's order, the orders and then the account, so a late payment, a new
 * gift, a first sign-in or another run either commits first and is seen by
 * the recheck, or waits for this transaction. The account stays as a
 * tombstone, which the purchases and pass changes keep naming.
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
 * Removes the logins that unpaid gifts and failed staff changes left for
 * people who never signed in, oldest first and at most
 * `unusedGiftLoginBatchSize` per run. Returns how many it removed.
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
