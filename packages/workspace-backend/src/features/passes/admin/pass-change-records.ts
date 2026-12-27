import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { reportReplayedAnswer } from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import type { AdministratorAccountActor } from "@deskohub/workspace-domain/features/administrators/account-role";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { remainingPassRefundValue } from "@deskohub/workspace-domain/features/passes/admin/pass-adjustments";
import { currencyCZK } from "@deskohub/workspace-domain/shared/money/currencies";
import { sameMoneyUnit } from "@deskohub/workspace-domain/shared/money/money";
import { and, eq, isNull } from "drizzle-orm";
import { Data, Effect, Schema } from "effect";
import { WorkspaceTransaction } from "../../../db/database.service";
import {
  orders,
  passAdministrationChanges,
  passPurchases,
  paymentAttempts,
} from "../../../db/schema";
import type { PassTransferProgress } from "../../../db/schema/pass-administration-changes";
import {
  admitPassHolder,
  findPassHolderAccount,
} from "../../account/backend/customer-account-by-email";
import { type PassChangeRequest, passChangeSchema } from "./pass-change";

export class PassChangeRefused extends Data.TaggedError("PassChangeRefused")<{
  readonly reason:
    | "not-found"
    | "changed"
    | "pending-change"
    | "successor-present"
    | "overlapping-pass"
    | "invalid-validity"
    | "refund-limit"
    | "first-use"
    | "pending-claims"
    | "holder-unavailable"
    | "capacity"
    | "provider";
}> {}

const sameChange = Schema.toEquivalence(passChangeSchema);

export const lockPassForChange = Effect.fn("lockPassForChange")(function* (
  id: OrderId
) {
  const { db } = yield* WorkspaceTransaction;
  // Payment finalization and withdrawal use the same order-before-pass order.
  const [order] = yield* db
    .select()
    .from(orders)
    .where(and(eq(orders.id, id), eq(orders.kind, "pass-purchase")))
    .for("no key update");
  if (!order) return yield* new PassChangeRefused({ reason: "not-found" });
  const [purchase] = yield* db
    .select()
    .from(passPurchases)
    .where(eq(passPurchases.id, id))
    .for("no key update");
  if (!purchase) return yield* new PassChangeRefused({ reason: "not-found" });
  return { order, purchase };
});

/**
 * The change as asked, naming the login a new holder's address got meanwhile.
 * A run that found none made up an account id, which no other run shares.
 */
const nameNewHolder = Effect.fnUntraced(function* (
  change: PassChangeRequest["change"],
  newLoginEmail: string | undefined
) {
  if (newLoginEmail === undefined || !("holderAccountId" in change))
    return change;
  const holderAccountId = yield* findPassHolderAccount(newLoginEmail);
  return holderAccountId ? { ...change, holderAccountId } : change;
});

/**
 * The record of a request that was sent before, or nothing for a new one.
 * Read it inside the lock its first run records the change under.
 */
export const readPassChangeReplay = Effect.fn("readPassChangeReplay")(
  function* (
    input: PassChangeRequest,
    actorAccountId: CustomerAccountId,
    newLoginEmail?: string
  ) {
    const { db } = yield* WorkspaceTransaction;
    const [change] = yield* db
      .select()
      .from(passAdministrationChanges)
      .where(eq(passAdministrationChanges.requestId, input.requestId));
    if (!change) return undefined;
    if (
      change.actorAccountId !== actorAccountId ||
      change.passId !== input.passId ||
      change.reason !== input.reason ||
      !sameChange(
        change.change,
        yield* nameNewHolder(input.change, newLoginEmail)
      )
    )
      return yield* new PassChangeRefused({ reason: "changed" });
    if (change.completedAt) yield* reportReplayedAnswer;
    return change;
  }
);

export const insertPassChange = Effect.fn("insertPassChange")(function* (
  input: PassChangeRequest,
  actor: AdministratorAccountActor,
  now: Temporal.Instant,
  outcome: "pending" | "completed",
  transferProgress?: PassTransferProgress
) {
  const { db } = yield* WorkspaceTransaction;
  const [record] = yield* db
    .insert(passAdministrationChanges)
    .values({
      requestId: input.requestId,
      passId: input.passId,
      actorAccountId: actor.accountId,
      actorAccountEmail: actor.email,
      change: input.change,
      reason: input.reason,
      requestedAt: now,
      completedAt: outcome === "completed" ? now : null,
      transferProgress,
    })
    .onConflictDoNothing()
    .returning();
  if (!record)
    return yield* new PassChangeRefused({ reason: "pending-change" });
  return record;
});

/**
 * Gives the pass's new holder a login if they have none, in the transaction
 * that records the change, so a refused change leaves none behind. Returns
 * the change naming the account that holds the pass.
 */
export const admitNewHolder = Effect.fn("admitNewHolder")(function* <
  Change extends { readonly holderAccountId: CustomerAccountId },
>(change: Change, newLoginEmail: string | undefined) {
  const holderAccountId = yield* admitPassHolder({
    accountId: change.holderAccountId,
    newLoginEmail,
  });
  if (!holderAccountId)
    return yield* new PassChangeRefused({ reason: "holder-unavailable" });
  return { ...change, holderAccountId };
});

export const requireNoPendingPassChange = Effect.fn(
  "requireNoPendingPassChange"
)(function* (id: OrderId) {
  const { db } = yield* WorkspaceTransaction;
  const [pending] = yield* db
    .select({ id: passAdministrationChanges.requestId })
    .from(passAdministrationChanges)
    .where(
      and(
        eq(passAdministrationChanges.passId, id),
        isNull(passAdministrationChanges.completedAt),
        isNull(passAdministrationChanges.failedAt)
      )
    )
    .limit(1);
  if (pending)
    return yield* new PassChangeRefused({ reason: "pending-change" });
});

export const markPassRefund = Effect.fn("markPassRefund")(function* (
  { order }: Effect.Success<ReturnType<typeof lockPassForChange>>,
  amountValue: number,
  now: Temporal.Instant
) {
  if (amountValue === 0) return;
  if (order.paymentState !== "paid" || !order.activePaymentAttemptId) {
    return yield* new PassChangeRefused({ reason: "refund-limit" });
  }
  const { db } = yield* WorkspaceTransaction;
  const [attempt] = yield* db
    .select({
      id: paymentAttempts.id,
      amountValue: paymentAttempts.amountValue,
      currency: paymentAttempts.currency,
      exponent: paymentAttempts.amountExponent,
      refundState: paymentAttempts.refundState,
      refundTargetValue: paymentAttempts.refundTargetValue,
      refundedAmountValue: paymentAttempts.refundedAmountValue,
    })
    .from(paymentAttempts)
    .where(
      and(
        eq(paymentAttempts.id, order.activePaymentAttemptId),
        eq(paymentAttempts.orderId, order.id),
        eq(paymentAttempts.state, "paid"),
        eq(paymentAttempts.provider, "nexi")
      )
    )
    .for("no key update");
  if (!attempt || !sameMoneyUnit(attempt, currencyCZK(0))) {
    return yield* new PassChangeRefused({ reason: "refund-limit" });
  }
  const target =
    attempt.refundTargetValue ??
    (attempt.refundState === "required" ? attempt.amountValue : 0);
  const refunded = attempt.refundedAmountValue ?? 0;
  if (
    amountValue >
    remainingPassRefundValue(attempt.amountValue, target, refunded)
  ) {
    return yield* new PassChangeRefused({ reason: "refund-limit" });
  }
  yield* db
    .update(paymentAttempts)
    .set({
      refundState: "required",
      refundTargetValue: Math.max(target, refunded) + amountValue,
      updatedAt: now,
    })
    .where(eq(paymentAttempts.id, attempt.id));
});
