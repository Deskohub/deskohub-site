import { claimEntryPackGifts } from "@deskohub/workspace-backend/features/passes/backend/claim-entry-pack-gifts";
import {
  canInvite,
  canResend,
  readPaidGiftRows,
} from "@deskohub/workspace-backend/features/passes/backend/entry-pack-gift-states";

export {
  type EntryPackGiftState,
  readEntryPackGiftState,
  recoverEntryPackGiftClaims,
} from "@deskohub/workspace-backend/features/passes/backend/entry-pack-gift-states";
export { claimEntryPackGifts };

import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, eq, lte } from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
  WorkspaceDatabase,
  WorkspaceTransaction,
} from "../../../db/database.service";
import {
  entryPackGiftInvitations,
  orders,
  type passPurchases,
} from "../../../db/schema";
import { makeSignedClaims } from "../../../shared/backend/signed-claims";
import {
  deriveSealedStateSubkey,
  type SealedStateKey,
  SealedStateKeys,
} from "../../../shared/sealed-state-keys.service";
import { findPurchaseLoginEmail } from "../../account/backend/customer-account-by-email";

type Purchase = typeof passPurchases.$inferSelect;
type Invitation = typeof entryPackGiftInvitations.$inferSelect;

const invitationLifetime = { hours: 7 * 24 };

const giftClaims = makeSignedClaims({
  purpose: "entry-pack-gift-invitation",
  schema: Schema.Struct({ contextId: Schema.String.check(Schema.isUUID()) }),
});

const invitationSigningKey = (key: SealedStateKey) =>
  deriveSealedStateSubkey(key, "workspace-entry-pack-gift-invitation");

export const makeEntryPackInvitationContext = (
  invitation: Invitation,
  key: SealedStateKey
) =>
  giftClaims.sign({ contextId: invitation.contextId }, [
    invitationSigningKey(key),
  ]);

/** Queue the first invitation in the transaction that issues the gift. */
export const queueInitialEntryPackGift = Effect.fnUntraced(function* (
  purchase: Purchase,
  requestedAt: Temporal.Instant
) {
  if (purchase.buyerAccountId === purchase.holderAccountId) return;

  const { db } = yield* WorkspaceTransaction;
  yield* db
    .insert(entryPackGiftInvitations)
    .values({
      orderId: purchase.id,
      holderAccountId: purchase.holderAccountId,
      generation: 0,
      attempts: 0,
      locale: purchase.locale,
      requestedAt,
      nextAttemptAt: requestedAt,
    })
    .onConflictDoNothing({ target: entryPackGiftInvitations.orderId });
});

/** Call under the order's fulfillment section to serialize against its sender. */
export const queueEntryPackGiftResend = Effect.fnUntraced(function* (
  orderId: OrderId,
  buyerAccountId: CustomerAccountId
) {
  const [row] = yield* readPaidGiftRows([orderId]);
  const now = yield* currentInstant;
  if (
    !row ||
    row.purchase.buyerAccountId !== buyerAccountId ||
    !canResend(row, now)
  ) {
    return false;
  }

  const { purchase, invitation } = row;
  const email = yield* findPurchaseLoginEmail(purchase.holderAccountId);
  if (!email) return false;

  const { db } = yield* WorkspaceDatabase;
  const contextId = crypto.randomUUID();
  yield* db
    .insert(entryPackGiftInvitations)
    .values({
      orderId,
      holderAccountId: purchase.holderAccountId,
      generation: invitation === null ? 0 : invitation.generation + 1,
      contextId,
      attempts: 0,
      locale: purchase.locale,
      requestedAt: now,
      nextAttemptAt: now,
      confirmationInvited: false,
    })
    .onConflictDoUpdate({
      target: entryPackGiftInvitations.orderId,
      set: {
        holderAccountId: purchase.holderAccountId,
        generation: invitation === null ? 0 : invitation.generation + 1,
        contextId,
        attempts: 0,
        locale: purchase.locale,
        requestedAt: now,
        firstAttemptAt: null,
        nextAttemptAt: now,
        sentAt: null,
        keyId: null,
        callbackOrigin: null,
        deliveryFingerprint: null,
      },
    });
  return true;
});

/** The link only prefills sign-in and never substitutes for authentication. */
export const resolveEntryPackGiftInvitation = Effect.fnUntraced(function* (
  contextSecret: string
) {
  if (contextSecret.length > 444) return undefined;

  const claims = yield* giftClaims
    .open(
      contextSecret,
      Effect.map(SealedStateKeys, ({ ring }) => {
        const [first, ...others] = ring;
        return [
          invitationSigningKey(first),
          ...others.map(invitationSigningKey),
        ] as const;
      })
    )
    .pipe(Effect.catch(() => Effect.succeed(undefined)));
  if (!claims) return undefined;

  const { db } = yield* WorkspaceDatabase;
  const [target] = yield* db
    .select({ orderId: entryPackGiftInvitations.orderId })
    .from(entryPackGiftInvitations)
    .where(eq(entryPackGiftInvitations.contextId, claims.contextId));
  if (!target) return undefined;

  const [row] = yield* readPaidGiftRows([target.orderId]);
  const now = yield* currentInstant;
  const invitation = row?.invitation;
  if (
    !row ||
    !invitation?.keyId ||
    !invitation.firstAttemptAt ||
    claims.contextId !== invitation.contextId ||
    !canInvite(row, now) ||
    Temporal.Instant.compare(
      now,
      invitation.firstAttemptAt.add(invitationLifetime)
    ) >= 0
  ) {
    return undefined;
  }

  const email = yield* findPurchaseLoginEmail(row.purchase.holderAccountId);
  return email
    ? {
        orderId: target.orderId,
        email,
        holderAccountId: row.purchase.holderAccountId,
      }
    : undefined;
});

export const readPendingEntryPackInvitation = Effect.fnUntraced(function* (
  orderId: OrderId,
  now: Temporal.Instant
) {
  const [row] = yield* readPaidGiftRows([orderId]);
  const invitation = row?.invitation;
  if (
    !row ||
    !invitation?.nextAttemptAt ||
    Temporal.Instant.compare(now, invitation.nextAttemptAt) < 0
  ) {
    return undefined;
  }
  return {
    invitation,
    purchase: row.purchase,
    deliverable: canInvite(row, now),
  };
});

export const entryPackGiftInvitationDue = (now: Temporal.Instant) =>
  and(
    eq(entryPackGiftInvitations.orderId, orders.id),
    lte(entryPackGiftInvitations.nextAttemptAt, now)
  );

/** Pin the buyer confirmation body before its first attempt. */
export const recordConfirmationInvitationState = Effect.fnUntraced(function* (
  orderId: OrderId
) {
  const { db } = yield* WorkspaceDatabase;
  const [existing] = yield* db
    .select({
      sentAt: entryPackGiftInvitations.sentAt,
      confirmationInvited: entryPackGiftInvitations.confirmationInvited,
    })
    .from(entryPackGiftInvitations)
    .where(eq(entryPackGiftInvitations.orderId, orderId));
  if (!existing) return false;
  if (existing.confirmationInvited !== null)
    return existing.confirmationInvited;

  const accepted = existing.sentAt !== null;
  yield* db
    .update(entryPackGiftInvitations)
    .set({ confirmationInvited: accepted })
    .where(eq(entryPackGiftInvitations.orderId, orderId));
  return accepted;
});
