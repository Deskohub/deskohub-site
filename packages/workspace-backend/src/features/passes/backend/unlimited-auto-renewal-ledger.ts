import type { NexiContractId } from "@deskohub/nexi";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import type { UnlimitedAutoRenewalDisclosure } from "@deskohub/workspace-domain/features/passes/unlimited-auto-renewal";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import type { PlainDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  and,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  notInArray,
  or,
  type SQL,
} from "drizzle-orm";
import { Data, Effect } from "effect";
import {
  type WorkspaceDatabaseClient,
  WorkspaceTransaction,
} from "../../../db/database.service";
import {
  unlimitedRenewalAgreements as agreements,
  unlimitedRenewalNotices as notices,
  passPurchases,
  type UnlimitedRenewalEndReason,
  type UnlimitedRenewalNoticeKind,
  type UnlimitedRenewalProblem,
} from "../../../db/schema";
import { isRenewalAgreementOpen } from "./unlimited-auto-renewals";

/** Records what the customer accepts. It renews nothing until its pass activates. */
export const recordUnlimitedRenewalAgreement = Effect.fn(
  "recordUnlimitedRenewalAgreement"
)(function* (input: {
  readonly accountId: CustomerAccountId;
  readonly paymentAttemptId: PaymentAttemptId;
  readonly disclosure: UnlimitedAutoRenewalDisclosure;
  readonly quoteFingerprint: string;
  readonly acceptedAt: Temporal.Instant;
  readonly providerContractId: NexiContractId;
}) {
  const { db } = yield* WorkspaceTransaction;
  const { disclosure } = input;
  yield* db.insert(agreements).values({
    accountId: input.accountId,
    acceptedAttemptId: input.paymentAttemptId,
    providerContractId: input.providerContractId,
    amountValue: disclosure.amount.value,
    amountExponent: disclosure.amount.exponent,
    currency: disclosure.amount.currency,
    termsPath: disclosure.termsPath,
    termsHash: disclosure.termsHash,
    quoteFingerprint: input.quoteFingerprint,
    acceptedAt: input.acceptedAt,
    nextRenewalOn: disclosure.nextRenewalOn,
  });
});

const noticesOfEnd = (
  reason: UnlimitedRenewalEndReason
): readonly UnlimitedRenewalNoticeKind[] => {
  switch (reason) {
    case "payment-failed":
      return ["customer-not-renewed"];
    case "not-renewed":
      return ["customer-not-renewed", "staff-not-renewed"];
    default:
      return [];
  }
};

/**
 * Ends every open agreement `which` selects, once and for all passes that
 * would follow. The emails an end calls for are queued with it, and the days
 * of a renewal that wasn't charged yet are given back. Returns what ended.
 */
const endRenewalAgreements = Effect.fnUntraced(function* (
  db: WorkspaceDatabaseClient,
  which: SQL | undefined,
  end: {
    readonly reason: UnlimitedRenewalEndReason;
    readonly at: Temporal.Instant;
    readonly problem?: UnlimitedRenewalProblem;
  }
) {
  const ended = yield* db
    .update(agreements)
    .set({
      endedAt: end.at,
      endReason: end.reason,
      ...(end.problem && { renewalProblem: end.problem }),
    })
    .where(and(isRenewalAgreementOpen, which))
    .returning();
  const due = ended.flatMap((agreement) =>
    noticesOfEnd(end.reason).map((kind) => ({
      agreementId: agreement.id,
      kind,
      renewalOn: agreement.nextRenewalOn,
    }))
  );
  if (due.length > 0)
    yield* db.insert(notices).values(due).onConflictDoNothing();
  const uncharged = ended.flatMap(({ renewalOrderId, chargeStartedAt }) =>
    renewalOrderId && !chargeStartedAt ? [renewalOrderId] : []
  );
  if (uncharged.length > 0) {
    // The pass reconciliation cancels the bookings of an order past its hold.
    yield* db
      .update(passPurchases)
      .set({ holdsExpireAt: end.at })
      .where(
        and(
          inArray(passPurchases.id, uncharged),
          eq(passPurchases.status, "pending_payment")
        )
      );
  }
  return ended;
});

/** Ends the renewal of the pass, if it is the one that renews next. */
export const endPassRenewal = Effect.fn("endPassRenewal")(function* (
  passId: OrderId,
  reason: "staff" | "withdrawn",
  at: Temporal.Instant
) {
  const { db } = yield* WorkspaceTransaction;
  yield* endRenewalAgreements(db, eq(agreements.currentPassId, passId), {
    reason,
    at,
  });
});

/** Ends the renewal at the customer's own request. */
export const endRenewalForCustomer = Effect.fn("endRenewalForCustomer")(
  function* (agreementId: string, at: Temporal.Instant) {
    const { db } = yield* WorkspaceTransaction;
    yield* endRenewalAgreements(db, eq(agreements.id, agreementId), {
      reason: "customer",
      at,
    });
  }
);

/** Ends every open renewal of an account that is being deleted. */
export const endRenewalsForAccount = (
  db: WorkspaceDatabaseClient,
  accountId: CustomerAccountId,
  at: Temporal.Instant
) =>
  endRenewalAgreements(db, eq(agreements.accountId, accountId), {
    reason: "account-closed",
    at,
  }).pipe(Effect.asVoid);

/**
 * Ends the agreements whose renewal date passed without a charge: those due
 * before `today`, and those due today once `todayMissed`. One whose charge
 * began stays open until Nexi's answer settles it.
 */
export const endMissedRenewals = Effect.fn("endMissedRenewals")(
  function* (input: {
    readonly at: Temporal.Instant;
    readonly today: PlainDate;
    readonly todayMissed: boolean;
  }) {
    const { db } = yield* WorkspaceTransaction;
    return yield* endRenewalAgreements(
      db,
      and(
        isNotNull(agreements.currentPassId),
        isNull(agreements.chargeStartedAt),
        or(
          lt(agreements.nextRenewalOn, input.today),
          input.todayMissed
            ? eq(agreements.nextRenewalOn, input.today)
            : undefined
        )
      ),
      { reason: "not-renewed", at: input.at }
    );
  }
);

/** The renewal's order ended unpaid, so its agreement renews no more. */
export const endRenewalOfOrder = Effect.fn("endRenewalOfOrder")(function* (
  orderId: OrderId,
  end: {
    readonly reason: "payment-failed" | "not-renewed";
    readonly at: Temporal.Instant;
    readonly problem?: UnlimitedRenewalProblem;
  }
) {
  const { db } = yield* WorkspaceTransaction;
  yield* endRenewalAgreements(db, eq(agreements.renewalOrderId, orderId), end);
});

/** Frees the agreement for another order after this one expired uncharged. */
export const releaseRenewalOrder = Effect.fn("releaseRenewalOrder")(function* (
  orderId: OrderId
) {
  const { db } = yield* WorkspaceTransaction;
  yield* db
    .update(agreements)
    .set({ renewalOrderId: null })
    .where(
      and(
        eq(agreements.renewalOrderId, orderId),
        isNull(agreements.chargeStartedAt)
      )
    );
});

/** Makes the order the only one the agreement's renewal on `renewalOn` may charge. */
export const claimRenewalOrder = Effect.fn("claimRenewalOrder")(
  function* (input: {
    readonly agreementId: string;
    readonly orderId: OrderId;
    readonly renewalOn: PlainDate;
  }) {
    const { db } = yield* WorkspaceTransaction;
    const [claimed] = yield* db
      .update(agreements)
      .set({ renewalOrderId: input.orderId })
      .where(
        and(
          eq(agreements.id, input.agreementId),
          isRenewalAgreementOpen,
          eq(agreements.nextRenewalOn, input.renewalOn),
          isNull(agreements.renewalOrderId)
        )
      )
      .returning({ id: agreements.id });
    return claimed !== undefined;
  }
);

export class RenewalChargeRefused extends Data.TaggedError(
  "RenewalChargeRefused"
) {}

/**
 * Admits the one charge a renewal gets, in the transaction that stores its
 * payment attempt. A second charge, and one after the renewal was turned off,
 * finds the agreement changed and is refused.
 */
export const startRenewalCharge = Effect.fn("startRenewalCharge")(
  function* (input: {
    readonly orderId: OrderId;
    readonly renewalOn: PlainDate;
    readonly providerContractId: NexiContractId;
    readonly amount: Money;
    readonly at: Temporal.Instant;
  }) {
    const { db } = yield* WorkspaceTransaction;
    const [started] = yield* db
      .update(agreements)
      .set({ chargeStartedAt: input.at, renewalProblem: null })
      .where(
        and(
          eq(agreements.renewalOrderId, input.orderId),
          isRenewalAgreementOpen,
          isNull(agreements.chargeStartedAt),
          eq(agreements.nextRenewalOn, input.renewalOn),
          eq(agreements.providerContractId, input.providerContractId),
          eq(agreements.amountValue, input.amount.value),
          eq(agreements.amountExponent, input.amount.exponent),
          eq(agreements.currency, input.amount.currency)
        )
      )
      .returning({ id: agreements.id });
    if (!started) return yield* new RenewalChargeRefused();
  }
);

const moveAgreementToPass = (
  db: WorkspaceDatabaseClient,
  { id, validUntil }: typeof passPurchases.$inferSelect,
  agreementId: string
) =>
  db
    .update(agreements)
    .set({
      currentPassId: id,
      nextRenewalOn: validUntil,
      renewalOrderId: null,
      renewalTriedAt: null,
      renewalProblem: null,
      chargeStartedAt: null,
    })
    .where(
      and(
        eq(agreements.id, agreementId),
        eq(agreements.renewalOrderId, id),
        // The customer was told that this renewal failed, so a payment found
        // later gives them its pass and renews nothing after it.
        or(
          isNull(agreements.endReason),
          notInArray(agreements.endReason, ["payment-failed", "not-renewed"])
        )
      )
    )
    .returning({ id: agreements.id });

const startAgreementWithPass = Effect.fnUntraced(function* (
  db: WorkspaceDatabaseClient,
  { id }: typeof passPurchases.$inferSelect,
  paidAttemptId: PaymentAttemptId | null
) {
  if (!paidAttemptId) return [];
  const started = yield* db
    .update(agreements)
    .set({ currentPassId: id })
    .where(
      and(
        eq(agreements.acceptedAttemptId, paidAttemptId),
        isNull(agreements.currentPassId)
      )
    )
    .returning({ id: agreements.id });
  for (const agreement of started) {
    yield* db
      .update(passPurchases)
      .set({ renewalAgreementId: agreement.id })
      .where(eq(passPurchases.id, id));
  }
  return started;
});

/**
 * Carries the agreements on when a paid Unlimited pass activates. The pass's
 * own agreement now renews this pass. Any other agreement of the holder whose
 * renewal date the pass covers is replaced by it.
 */
export const continueRenewalsWithPass = Effect.fn("continueRenewalsWithPass")(
  function* (
    purchase: typeof passPurchases.$inferSelect,
    paidAttemptId: PaymentAttemptId | null,
    at: Temporal.Instant
  ) {
    if (purchase.product !== "unlimited") return;
    const { db } = yield* WorkspaceTransaction;
    const [own] = purchase.renewalAgreementId
      ? yield* moveAgreementToPass(db, purchase, purchase.renewalAgreementId)
      : yield* startAgreementWithPass(db, purchase, paidAttemptId);
    yield* endRenewalAgreements(
      db,
      and(
        eq(agreements.accountId, purchase.holderAccountId),
        isNotNull(agreements.currentPassId),
        own && ne(agreements.id, own.id),
        gte(agreements.nextRenewalOn, purchase.validFrom),
        lt(agreements.nextRenewalOn, purchase.validUntil)
      ),
      { reason: "replaced", at }
    );
  }
);

/** Moves the pass's open renewal to the pass's new exclusive end date. */
export const syncPassUnlimitedAutoRenewalDate = Effect.fn(
  "syncPassUnlimitedAutoRenewalDate"
)(function* (passId: OrderId, nextRenewalOn: PlainDate) {
  const { db } = yield* WorkspaceTransaction;
  yield* db
    .update(agreements)
    .set({ nextRenewalOn })
    .where(and(eq(agreements.currentPassId, passId), isRenewalAgreementOpen));
});
