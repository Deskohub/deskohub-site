import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, eq, inArray, isNotNull, ne, or } from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import {
  customerAccounts,
  entryPackGiftInvitations,
  orders,
  passPurchases,
  paymentAttempts,
} from "../../../db/schema";
import { claimEntryPackGifts } from "./claim-entry-pack-gifts";

const maxResends = 3;
const resendCooldown = { minutes: 15 };
export const readPaidGiftRows = Effect.fnUntraced(function* (
  orderIds: readonly OrderId[]
) {
  const { db } = yield* WorkspaceDatabase;
  return yield* db
    .select({
      purchase: passPurchases,
      invitation: entryPackGiftInvitations,
      holderDeletedAt: customerAccounts.deletedAt,
      refundState: paymentAttempts.refundState,
      paymentAttemptState: paymentAttempts.state,
      paymentState: orders.paymentState,
      refundTarget: paymentAttempts.refundTargetValue,
      refundedAmount: paymentAttempts.refundedAmountValue,
      paidAmount: paymentAttempts.amountValue,
    })
    .from(passPurchases)
    .innerJoin(orders, eq(orders.id, passPurchases.id))
    .innerJoin(
      customerAccounts,
      eq(customerAccounts.id, passPurchases.holderAccountId)
    )
    .leftJoin(
      entryPackGiftInvitations,
      and(
        eq(entryPackGiftInvitations.orderId, passPurchases.id),
        eq(
          entryPackGiftInvitations.holderAccountId,
          passPurchases.holderAccountId
        )
      )
    )
    .leftJoin(
      paymentAttempts,
      and(
        eq(paymentAttempts.id, orders.activePaymentAttemptId),
        eq(paymentAttempts.orderId, orders.id)
      )
    )
    .where(
      and(
        inArray(passPurchases.id, orderIds),
        ne(passPurchases.buyerAccountId, passPurchases.holderAccountId),
        eq(orders.kind, "pass-purchase"),
        or(
          and(eq(orders.paymentState, "paid"), isNotNull(orders.paidAt)),
          and(
            eq(orders.paymentState, "complimentary"),
            eq(orders.fulfillmentState, "fulfilled")
          )
        )
      )
    );
});

export type PaidGift = Effect.Success<
  ReturnType<typeof readPaidGiftRows>
>[number];

export const canInvite = (row: PaidGift, now: Temporal.Instant) =>
  row.holderDeletedAt === null &&
  row.purchase.giftClaimedAt === null &&
  row.purchase.status === "active" &&
  (row.paymentState === "complimentary" ||
    (row.purchase.giftIssuedAt === null && row.refundState === null) ||
    (row.paymentAttemptState === "paid" &&
      (row.refundState === "not_required" ||
        (row.refundTarget !== null &&
          row.paidAmount !== null &&
          Math.max(row.refundTarget, row.refundedAmount ?? 0) <
            row.paidAmount)))) &&
  Temporal.PlainDate.compare(
    now
      .toZonedDateTimeISO(workspaceSiteConstants.location.timeZone)
      .toPlainDate(),
    row.purchase.validUntil
  ) < 0;

export const canResend = (row: PaidGift, now: Temporal.Instant) =>
  canInvite(row, now) &&
  (row.invitation === null ||
    (row.invitation.nextAttemptAt === null &&
      row.invitation.generation - row.invitation.firstGeneration < maxResends &&
      Temporal.Instant.compare(
        now,
        (
          row.invitation.sentAt ??
          row.invitation.firstAttemptAt ??
          row.invitation.requestedAt
        ).add(resendCooldown)
      ) >= 0));

export type EntryPackGiftState = {
  readonly invitation: "not_sent" | "pending" | "sent" | "failed";
  readonly claimed: boolean;
  readonly canResend: boolean;
};

/** The caller authorizes these order IDs before reading the buyer's state. */
export const readEntryPackGiftStates = Effect.fn("readEntryPackGiftStates")(
  function* (orderIds: readonly OrderId[]) {
    if (orderIds.length === 0) return new Map<OrderId, EntryPackGiftState>();
    const rows = yield* readPaidGiftRows(orderIds);
    const now = yield* currentInstant;
    return new Map<OrderId, EntryPackGiftState>(
      rows.map((row) => {
        const { invitation, purchase } = row;
        let state: EntryPackGiftState["invitation"] = "not_sent";
        if (invitation?.sentAt) state = "sent";
        else if (invitation?.nextAttemptAt && canInvite(row, now))
          state = "pending";
        else if (invitation?.attempts && !invitation.nextAttemptAt)
          state = "failed";
        return [
          purchase.id,
          {
            invitation: state,
            claimed: purchase.giftClaimedAt !== null,
            canResend: canResend(row, now),
          },
        ];
      })
    );
  }
);

export const readEntryPackGiftState = (orderId: OrderId) =>
  readEntryPackGiftStates([orderId]).pipe(
    Effect.map(
      (states): EntryPackGiftState =>
        states.get(orderId) ?? {
          invitation: "not_sent",
          claimed: false,
          canResend: false,
        }
    )
  );

/** The auth boundary calls this only for a newly created verified session. */
/** Retries a claim write that the verified sign-in could not complete. */
export const recoverEntryPackGiftClaims = (
  accountId: CustomerAccountId,
  verifiedSignInAt: Temporal.Instant | undefined
) =>
  verifiedSignInAt === undefined
    ? Effect.void
    : claimEntryPackGifts(accountId, verifiedSignInAt).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Entry pack gift claim recovery failed", { cause })
        )
      );
