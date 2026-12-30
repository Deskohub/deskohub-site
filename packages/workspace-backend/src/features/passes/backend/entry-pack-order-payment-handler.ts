import { DotyposService } from "@deskohub/dotypos";
import type { NexiContractId } from "@deskohub/nexi";
import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import {
  isEndedUnpaidPaymentState,
  type OrderId,
} from "@deskohub/workspace-domain/features/order/order";
import { isEntryPackQuoteExpired } from "@deskohub/workspace-domain/features/passes/pass-offer";
import {
  passPurchaseQuoteCodec,
  withPassPurchaseCoffee,
} from "@deskohub/workspace-domain/features/passes/pass-purchase-quote";
import type { UnlimitedAutoRenewalDisclosure } from "@deskohub/workspace-domain/features/passes/unlimited-auto-renewal";
import { moneyEquals } from "@deskohub/workspace-domain/shared/money/money";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, eq } from "drizzle-orm";
import { Context, Data, Effect, Option, Schema } from "effect";
import {
  WorkspaceDatabase,
  WorkspaceTransaction,
} from "../../../db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "../../../db/postgres-advisory-lock";
import {
  orders,
  passPurchases,
  paymentAttempts,
  workspaceReservations,
} from "../../../db/schema";
import { WorkspaceLockSections } from "../../../db/workspace-locks";
import type { PassPurchaseAccountingSnapshot } from "../../accounting/accounting-document-snapshot-schema";
import { AccountingDocumentSnapshots } from "../../accounting/accounting-document-snapshots";
import { CheckoutAnalytics } from "../../checkout/backend/analytics/checkout-analytics.service";
import { PaymentSubmitDocuments } from "../../checkout/backend/checkout/payment-submit-documents";
import type {
  AdmittingOrderPaymentHandler,
  PaymentAdmission,
} from "../../checkout/backend/payment/order-payment-handler";
import { explainedEndingColumns } from "../../checkout/backend/payment/unpaid-outcome";
import { toPaymentAttempt } from "../../checkout/backend/repositories/payment-attempt.repository";
import {
  attachPaymentProviderSession,
  insertPaymentAttempt,
  markPaymentAttemptPaid,
  markPaymentAttemptTerminal,
  recordPaymentSessionFailure,
} from "../../checkout/backend/repositories/payment-attempt-writes";
import type { PaymentLifecycleRepositoryError } from "../../checkout/backend/repositories/payment-lifecycle.repository";
import {
  persistDiscountApplications,
  reserveCommittedClaims,
  validateDiscountCommitment,
  validateInternalPaymentCommitment,
} from "../../checkout/backend/repositories/payment-lifecycle.repository";
import {
  lifecycleStateError,
  PaymentLifecycleStateError,
  type PaymentLifecycleTransition,
} from "../../checkout/backend/repositories/payment-lifecycle-state";
import {
  type DiscountCommitment,
  getDiscountCommitmentPayload,
} from "../../discounts/commitment";
import { PromotionClaims } from "../../discounts/promotion-claims";
import { ReferralInvitationLedger } from "../../referrals/referral-invitation-ledger";
import { GoogleCalendarWorkspaceLimitationsService } from "../../reservation/backend/google-calendar-workspace-limitations.service";
import { WorkspaceReservationRepository } from "../../reservation/backend/workspace-reservation.repository";
import { getPassPurchasePriceFingerprint } from "./entry-pack-quote";
import {
  hasUnlimitedPassFirstDayEnded,
  isUnsolicitedPartialPassRefund,
  requireFullPassRefund,
  settlePassPurchase,
} from "./entry-pack-settlement";
import {
  matchesUnlimitedAutoRenewalAuthorization,
  readUnlimitedAutoRenewalDisclosure,
} from "./unlimited-auto-renewal";
import {
  findRenewalOfOrder,
  recordUnlimitedRenewalAgreement,
  startRenewalCharge,
} from "./unlimited-auto-renewal-ledger";
import { readPayableUnlimitedHolds } from "./unlimited-pass-holds";
import { requireUnlimitedPassWindow } from "./unlimited-pass-orders";
import { prepareUnlimitedPassRecovery } from "./unlimited-pass-recovery";

class UnlimitedPassFirstDayEnded extends Data.TaggedError(
  "UnlimitedPassFirstDayEnded"
) {}

export type EntryPackPaymentAdmissionDetails = {
  readonly approvedAfterAttemptId: PaymentAttemptId | null;
  readonly recordConsent: Effect.Effect<void, PaymentLifecycleRepositoryError>;
  readonly commitment: DiscountCommitment;
  readonly snapshot: PassPurchaseAccountingSnapshot;
  /** The renewal a customer accepts with this payment, or the one this payment is for. */
  readonly renewal?:
    | {
        readonly kind: "accepted";
        readonly providerContractId: NexiContractId;
        readonly disclosure: UnlimitedAutoRenewalDisclosure;
        readonly quoteFingerprint: string;
      }
    | {
        readonly kind: "charged";
        readonly providerContractId: NexiContractId;
      };
};

const approvalOperation =
  "PaymentLifecycleRepository.admitEntryPackPaymentApproval";
const firstDayAdmissionOperation =
  "PaymentLifecycleRepository.admitUnlimitedPassFirstDay";

export const isStaleEntryPackPaymentApproval = (
  error: Error
): error is PaymentLifecycleStateError =>
  error instanceof PaymentLifecycleStateError &&
  error.operation === approvalOperation;

const staleApproval = (orderId: OrderId) =>
  new PaymentLifecycleStateError({
    operation: approvalOperation,
    paymentReference: { type: "orderId", id: orderId },
    message: "The approved Entry pack payment attempt changed.",
  });

export const isUnlimitedPassFirstDayAdmissionExpired = (
  error: Error
): error is PaymentLifecycleStateError & {
  readonly operation: typeof firstDayAdmissionOperation;
} =>
  error instanceof PaymentLifecycleStateError &&
  error.operation === firstDayAdmissionOperation;

const firstDayAdmissionExpired = (orderId: OrderId) =>
  new PaymentLifecycleStateError({
    operation: firstDayAdmissionOperation,
    paymentReference: { type: "orderId", id: orderId },
    message:
      "The first Unlimited pass service day ended. Choose a new start date.",
  });

type Handler = AdmittingOrderPaymentHandler<EntryPackPaymentAdmissionDetails>;
type ProviderAdmission = Pick<
  Parameters<Handler["admitProvider"]>[0],
  "provider" | "providerOrderId"
>;
type Verification = Parameters<Handler["markPaid"]>[0];
type PackOrder = typeof orders.$inferSelect;
type AttemptRow = typeof paymentAttempts.$inferSelect;

const paymentError = (orderId: OrderId, message: string) =>
  lifecycleStateError(
    "entryPackPayment",
    { type: "orderId", id: orderId },
    message
  );

const transition = (
  attempt: AttemptRow,
  changed: boolean,
  timestamp = attempt.updatedAt
) => ({ attempt: toPaymentAttempt(attempt), changed, timestamp });

const setPaid = Effect.fnUntraced(function* (
  order: PackOrder,
  attempt: AttemptRow,
  paidAt: Temporal.Instant
) {
  const { db } = yield* WorkspaceTransaction;
  yield* db
    .update(orders)
    .set({
      paymentState: "paid",
      activePaymentAttemptId: attempt.id,
      paidAt,
      updatedAt: paidAt,
    })
    .where(eq(orders.id, order.id));
  yield* settlePassPurchase(order.id);
  return transition(attempt, true, paidAt);
});

const redeemClaims = Effect.fnUntraced(function* (
  order: PackOrder,
  attemptId: AttemptRow["id"],
  paidAt: Temporal.Instant,
  readmitReleased: boolean
) {
  yield* ReferralInvitationLedger.ensureFirstPaid({
    orderId: order.id,
    dotyposCustomerId: order.dotyposCustomerId,
    paymentAttemptId: attemptId,
  });
  yield* PromotionClaims.redeem({
    paymentAttemptId: attemptId,
    redeemedAt: paidAt,
    readmitReleased,
  });
  yield* ReferralInvitationLedger.redeem({
    orderId: order.id,
    paymentAttemptId: attemptId,
    redeemedAt: paidAt,
    readmitReleased,
  });
});

/**
 * The pass-purchase order handler. Fulfillment (the buyer's receipt, invoice
 * and gift invitation) belongs to its runtime, which passes it in.
 */
export const makeEntryPackOrderPaymentHandler = Effect.fn(
  "passPurchase.makeOrderPaymentHandler"
)(function* (fulfill: (orderId: OrderId) => Effect.Effect<void, Error>) {
  const { db, transaction } = yield* WorkspaceDatabase;
  const advisoryLock = yield* WorkspaceDatabaseAdvisoryLock;
  const dotypos = yield* Effect.serviceOption(DotyposService);
  const calendarLimitations = yield* Effect.serviceOption(
    GoogleCalendarWorkspaceLimitationsService
  );
  const reservations = yield* Effect.serviceOption(
    WorkspaceReservationRepository
  );
  const analytics = yield* CheckoutAnalytics;
  const snapshots = yield* AccountingDocumentSnapshots;
  const paymentDocuments = yield* PaymentSubmitDocuments;
  const services = Context.make(WorkspaceDatabase, { db, transaction });

  const readOrder = (orderId: OrderId) =>
    db
      .select()
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.kind, "pass-purchase")));
  const readAttempt = (orderId: OrderId, id: AttemptRow["id"]) =>
    db
      .select()
      .from(paymentAttempts)
      .where(
        and(eq(paymentAttempts.orderId, orderId), eq(paymentAttempts.id, id))
      );

  // Take the buyer's referral locks before touching rows that other payment paths lock.
  const lockOrder = Effect.fnUntraced(function* (
    id: OrderId,
    records: Parameters<
      typeof ReferralInvitationLedger.lockFirstBooking
    >[0]["records"]
  ) {
    const [identity] = yield* readOrder(id);
    if (!identity)
      return yield* paymentError(id, "The Entry pack order was not found.");
    yield* ReferralInvitationLedger.lockFirstBooking({
      dotyposCustomerId: identity.dotyposCustomerId,
      records,
    });
    const [locked] = yield* readOrder(id).for("no key update");
    if (!locked)
      return yield* paymentError(id, "The Entry pack order was not found.");
    return locked;
  });

  const admit = Effect.fnUntraced(function* (
    input: PaymentAdmission<EntryPackPaymentAdmissionDetails>,
    providerAdmission?: ProviderAdmission
  ) {
    const commitment = getDiscountCommitmentPayload(input.details.commitment);
    const claims = yield* providerAdmission === undefined
      ? validateInternalPaymentCommitment(commitment, input.amount)
      : validateDiscountCommitment(commitment);
    const order = yield* lockOrder(input.orderId, {
      admittedInvitation: claims.referral !== undefined,
    });
    const [pack] = yield* db
      .select()
      .from(passPurchases)
      .where(eq(passPurchases.id, order.id));
    const { product: snapshotProduct, coffeeAmountMinor } =
      input.details.snapshot;
    if (
      !pack ||
      pack.locale !== input.locale ||
      commitment.product.kind !== pack.product ||
      commitment.product.tier !== pack.tier ||
      (commitment.product.kind === "entry-pack" &&
        commitment.product.size !== pack.entryCount) ||
      commitment.firstServiceDate !== pack.validFrom ||
      snapshotProduct.kind !== pack.product ||
      snapshotProduct.tier !== pack.tier ||
      (snapshotProduct.kind === "entry-pack" &&
        snapshotProduct.size !== pack.entryCount) ||
      input.details.snapshot.serviceDate !== pack.validFrom ||
      (coffeeAmountMinor !== undefined) !== Boolean(pack.unlimitedCoffee) ||
      !moneyEquals(
        withPassPurchaseCoffee(
          pack.quote.discountedSubtotal,
          coffeeAmountMinor
        ),
        input.amount
      )
    ) {
      return yield* paymentError(
        order.id,
        "The Entry pack price no longer matches the purchase."
      );
    }
    if (
      order.activePaymentAttemptId !== input.details.approvedAfterAttemptId ||
      (order.activePaymentAttemptId
        ? !isEndedUnpaidPaymentState(order.paymentState)
        : order.paymentState !== "not_started")
    )
      return yield* staleApproval(order.id);

    const renewal = input.details.renewal;
    if (
      pack.autoRenew !== Boolean(renewal) ||
      (pack.renewalAgreementId !== null) !== (renewal?.kind === "charged")
    ) {
      return yield* paymentError(
        order.id,
        "The renewal authorization is missing or unexpected."
      );
    }
    if (renewal?.kind === "accepted") {
      const disclosure = yield* readUnlimitedAutoRenewalDisclosure(pack).pipe(
        Effect.provideService(PaymentSubmitDocuments, paymentDocuments)
      );
      const storedQuote = Schema.decodeUnknownOption(passPurchaseQuoteCodec)(
        pack.quote
      );
      if (
        !disclosure ||
        pack.buyerAccountId !== pack.holderAccountId ||
        providerAdmission?.provider !== "nexi" ||
        !matchesUnlimitedAutoRenewalAuthorization(
          renewal.disclosure,
          disclosure
        ) ||
        Option.isNone(storedQuote) ||
        getPassPurchasePriceFingerprint(
          storedQuote.value,
          coffeeAmountMinor ?? null
        ) !== renewal.quoteFingerprint
      ) {
        return yield* paymentError(
          order.id,
          "The renewal authorization no longer matches the purchase."
        );
      }
    }

    if (order.activePaymentAttemptId) {
      const [prior] = yield* readAttempt(
        order.id,
        order.activePaymentAttemptId
      );
      if (
        !prior ||
        !isEndedUnpaidPaymentState(prior.state) ||
        prior.refundState !== "not_required"
      )
        return yield* staleApproval(order.id);
    }
    const now = yield* currentInstant;
    if (
      pack.product === "entry-pack" &&
      isEntryPackQuoteExpired(now, pack.validUntil)
    ) {
      return yield* paymentError(
        order.id,
        "The Entry pack quote expired. Request a new quote."
      );
    }
    if (pack.product === "unlimited") {
      if (hasUnlimitedPassFirstDayEnded(pack, now)) {
        return yield* firstDayAdmissionExpired(order.id);
      }
      yield* readPayableUnlimitedHolds(pack).pipe(
        Effect.catchTag("UnlimitedPassHoldsUnavailable", () =>
          Effect.fail(staleApproval(order.id))
        )
      );
    }
    yield* ReferralInvitationLedger.admitFirstBooking({
      orderId: order.id,
      dotyposCustomerId: order.dotyposCustomerId,
      admitsInvitation: claims.referral !== undefined,
    }).pipe(
      Effect.catchTag("ReferralFirstBookingAdmittedError", ({ message }) =>
        Effect.fail(paymentError(order.id, message))
      )
    );

    yield* input.details.recordConsent;
    if (
      pack.product === "unlimited" &&
      hasUnlimitedPassFirstDayEnded(pack, yield* currentInstant)
    ) {
      return yield* firstDayAdmissionExpired(order.id);
    }
    const attempt = yield* insertPaymentAttempt({
      orderId: order.id,
      workspaceReservationId: null,
      amount: input.amount,
      ...(providerAdmission ?? { provider: "internal", paidAt: now }),
    });
    if (renewal?.kind === "accepted") {
      yield* recordUnlimitedRenewalAgreement({
        accountId: pack.buyerAccountId,
        paymentAttemptId: attempt.id,
        disclosure: renewal.disclosure,
        quoteFingerprint: renewal.quoteFingerprint,
        acceptedAt: now,
        providerContractId: renewal.providerContractId,
      });
    }
    if (renewal?.kind === "charged") {
      yield* startRenewalCharge({
        orderId: order.id,
        renewalOn: pack.validFrom,
        providerContractId: renewal.providerContractId,
        amount: input.amount,
        at: now,
      }).pipe(
        Effect.catchTag("RenewalChargeRefused", () =>
          Effect.fail(
            paymentError(order.id, "The renewal may not be charged now.")
          )
        )
      );
    }
    yield* snapshots.recordPassPurchase({
      snapshot: input.details.snapshot,
      paymentAttemptId: attempt.id,
      orderId: order.id,
      dotyposCustomerId: order.dotyposCustomerId,
      amount: input.amount,
      locale: input.locale,
    });
    const applicationRows = yield* persistDiscountApplications({
      commitment,
      paymentAttemptId: attempt.id,
      workspaceReservationId: null,
    });
    yield* reserveCommittedClaims({
      claimedApplications: claims,
      applicationRows,
      paymentAttemptId: attempt.id,
      locale: input.locale,
      reservationCustomerId: order.dotyposCustomerId,
      reservationExpiresAt: now.add({ hours: 1 }),
      firstServiceDate: pack.validFrom,
    });
    if (!providerAdmission) {
      yield* redeemClaims(order, attempt.id, now, false);
      return yield* setPaid(order, attempt, now);
    }
    yield* db
      .update(orders)
      .set({
        activePaymentAttemptId: attempt.id,
        paymentState: "pending",
        updatedAt: now,
      })
      .where(eq(orders.id, order.id));
    if (pack.product === "unlimited") {
      yield* db
        .update(workspaceReservations)
        .set({ paymentState: "pending", updatedAt: now })
        .where(eq(workspaceReservations.passId, order.id));
    }
    if (pack.status === "void") {
      yield* db
        .update(passPurchases)
        .set({ status: "pending_payment" })
        .where(
          and(eq(passPurchases.id, order.id), eq(passPurchases.status, "void"))
        );
    }
    return transition(attempt, true, now);
  });

  const recordLateCapture = Effect.fnUntraced(function* (
    input: Verification,
    attempt: AttemptRow,
    refundRequired: boolean
  ) {
    const [paid] = yield* db
      .update(paymentAttempts)
      .set({
        state: "paid",
        refundState: refundRequired ? "required" : "not_required",
        ...explainedEndingColumns(null),
        lastWebhookEventId: input.webhookEventId,
        lastProviderOperationId: input.providerOperationId,
        lastProviderStatus: input.providerStatus,
        updatedAt: input.paidAt,
      })
      .where(eq(paymentAttempts.id, attempt.id))
      .returning();
    if (!paid)
      return yield* paymentError(
        input.orderId,
        "The late Entry pack attempt was not found."
      );
    return paid;
  });

  /** The pass's paid transition, or undefined when the capture is refunded. */
  const recoverEntryPack = Effect.fn("entryPack.recoverPayment")(function* (
    input: Verification
  ) {
    const order = yield* lockOrder(input.orderId, { claimOf: input.id });
    const [attempt] = yield* readAttempt(order.id, input.id).for("update");
    if (!attempt || attempt.provider === "internal") {
      return yield* paymentError(
        order.id,
        "The late Entry pack attempt was not found."
      );
    }
    if (attempt.state === "paid")
      return order.activePaymentAttemptId === attempt.id &&
        order.paymentState === "paid"
        ? transition(attempt, false, order.paidAt ?? attempt.updatedAt)
        : undefined;
    if (!isEndedUnpaidPaymentState(attempt.state)) {
      return yield* paymentError(
        order.id,
        "Only a terminal attempt can be recovered."
      );
    }

    if (
      order.activePaymentAttemptId === attempt.id &&
      isEndedUnpaidPaymentState(order.paymentState)
    ) {
      const recovered = yield* transaction(
        Effect.gen(function* () {
          yield* redeemClaims(order, attempt.id, input.paidAt, true);
          const paid = yield* recordLateCapture(input, attempt, false);
          return yield* setPaid(order, paid, input.paidAt);
        }).pipe(Effect.provide(services))
      ).pipe(
        Effect.catchTag("DiscountClaimError", () => Effect.succeed(undefined))
      );
      if (recovered) return recovered;
    }
    yield* recordLateCapture(input, attempt, true);
    return undefined;
  });

  /**
   * The pass's paid transition, "prepare" when its days must be held again
   * first, or undefined when the capture is refunded.
   */
  const finishUnlimitedRecovery = Effect.fn("unlimitedPass.finishRecovery")(
    function* (
      orderId: OrderId,
      attemptId: PaymentAttemptId,
      prep?: "ready" | "unavailable",
      verification?: Verification
    ) {
      const order = yield* lockOrder(
        orderId,
        prep === "ready" ? { claimOf: attemptId } : "nothing"
      );
      const [existing] = yield* readAttempt(orderId, attemptId).for("update");
      if (!existing || existing.provider === "internal") {
        return yield* paymentError(
          orderId,
          "The late Unlimited pass attempt was not found."
        );
      }
      if (
        existing.state !== "paid" &&
        (!verification || !isEndedUnpaidPaymentState(existing.state))
      ) {
        return yield* paymentError(
          orderId,
          "Only a verified terminal attempt can start recovery."
        );
      }
      // The attempt records the verified provider capture before any provider work.
      const newCapture = existing.state !== "paid" ? verification : undefined;
      const attempt = newCapture
        ? yield* recordLateCapture(newCapture, existing, false)
        : existing;

      const winningAttempt = order.activePaymentAttemptId === attempt.id;
      if (winningAttempt && order.paymentState === "paid")
        return transition(attempt, false, order.paidAt ?? attempt.updatedAt);

      // The customer was told to buy that period themselves once the renewal's
      // charge was written off, so its money goes back and never buys a pass.
      const canRecover =
        winningAttempt &&
        isEndedUnpaidPaymentState(order.paymentState) &&
        !(yield* findRenewalOfOrder(db, orderId));
      const capturedAt = newCapture?.paidAt ?? order.paidAt;
      if (canRecover && newCapture) {
        // The order retains the winning capture time when later refund writes
        // change the attempt's updatedAt.
        yield* db
          .update(orders)
          .set({ paidAt: newCapture.paidAt })
          .where(eq(orders.id, orderId));
      }
      const refundAllowsRecovery = attempt.refundState === "not_required";
      if (
        canRecover &&
        capturedAt &&
        refundAllowsRecovery &&
        prep !== "unavailable"
      ) {
        if (!prep) return "prepare" as const;
        const [purchase] = yield* db
          .select()
          .from(passPurchases)
          .where(eq(passPurchases.id, orderId));
        if (purchase?.status === "pending_payment") {
          // A failed local read or an expired replacement hold leaves the captured
          // attempt for reconciliation. A rejected claim is a definitive refusal.
          yield* readPayableUnlimitedHolds(purchase);
          const recovered = yield* transaction(
            Effect.gen(function* () {
              yield* requireUnlimitedPassWindow({
                orderId,
                holderAccountId: purchase.holderAccountId,
                validFrom: purchase.validFrom,
                validUntil: purchase.validUntil,
              });
              yield* redeemClaims(order, attempt.id, capturedAt, true);
              if (
                hasUnlimitedPassFirstDayEnded(purchase, yield* currentInstant)
              ) {
                return yield* new UnlimitedPassFirstDayEnded();
              }
              return yield* setPaid(order, attempt, capturedAt);
            }).pipe(Effect.provide(services))
          ).pipe(
            Effect.catchTags({
              DiscountClaimError: () => Effect.succeed(undefined),
              UnlimitedPassAdmissionError: () => Effect.succeed(undefined),
              UnlimitedPassFirstDayEnded: () => Effect.succeed(undefined),
            })
          );
          if (recovered) return recovered;
        }
      }

      if (
        !canRecover ||
        !capturedAt ||
        prep === "unavailable" ||
        (prep === "ready" && refundAllowsRecovery) ||
        // Part of the money already went back, so staff return the rest.
        isUnsolicitedPartialPassRefund(attempt)
      ) {
        yield* requireFullPassRefund(attempt, yield* currentInstant);
      }
      if (canRecover) yield* settlePassPurchase(orderId);
      return undefined;
    }
  );

  const recoverUnlimited = Effect.fn("unlimitedPass.recoverPayment")(
    function* (
      orderId: OrderId,
      attemptId: PaymentAttemptId,
      verification?: Verification
    ) {
      const next = yield* transaction(
        finishUnlimitedRecovery(orderId, attemptId, undefined, verification)
      );
      if (next !== "prepare") return next;
      if (
        Option.isNone(dotypos) ||
        Option.isNone(calendarLimitations) ||
        Option.isNone(reservations)
      ) {
        return yield* paymentError(
          orderId,
          "Unlimited pass recovery providers are unavailable."
        );
      }
      const ready = yield* prepareUnlimitedPassRecovery(
        orderId,
        attemptId
      ).pipe(
        Effect.provideService(DotyposService, dotypos.value),
        Effect.provideService(
          GoogleCalendarWorkspaceLimitationsService,
          calendarLimitations.value
        ),
        Effect.provideService(
          WorkspaceReservationRepository,
          reservations.value
        )
      );
      const finished = yield* transaction(
        finishUnlimitedRecovery(
          orderId,
          attemptId,
          ready ? "ready" : "unavailable"
        )
      );
      return finished === "prepare" ? undefined : finished;
    },
    (effect, orderId) =>
      effect.pipe(
        WorkspaceLockSections.unlimitedPassRecovery(orderId),
        Effect.provideService(WorkspaceDatabaseAdvisoryLock, advisoryLock),
        Effect.provide(services)
      )
  );

  /** Counts a payment recovery that made the pass paid, then delivers it. */
  const deliverRecovered = Effect.fnUntraced(function* (
    orderId: OrderId,
    recovered: PaymentLifecycleTransition | undefined
  ) {
    if (!recovered) return;
    if (recovered.changed) {
      yield* analytics.paymentCompleted({
        attempt: recovered.attempt,
        timestamp: recovered.timestamp,
      });
    }
    yield* fulfill(orderId);
  });

  return {
    load: (orderId) =>
      readOrder(orderId).pipe(
        Effect.map(([order]) =>
          order ? { ...order, logFields: { orderId } } : null
        )
      ),
    admitProvider: ({ provider, providerOrderId, ...input }) =>
      transaction(
        admit(input, { provider, providerOrderId }).pipe(
          Effect.provide(services)
        )
      ).pipe(Effect.map(({ attempt }) => attempt)),
    admitInternal: (input) =>
      transaction(admit(input).pipe(Effect.provide(services))),
    attachProviderSession: (input) =>
      attachPaymentProviderSession(input).pipe(Effect.provide(services)),
    recordSessionFailure: (input) =>
      recordPaymentSessionFailure(input).pipe(Effect.provide(services)),
    markPaid: (input) =>
      transaction(
        Effect.gen(function* () {
          const order = yield* lockOrder(input.orderId, {
            claimOf: input.id,
          });
          const [existing] = yield* readAttempt(order.id, input.id);
          if (existing?.state === "paid")
            return transition(
              existing,
              false,
              order.paidAt ?? existing.updatedAt
            );
          if (
            order.paymentState !== "pending" ||
            order.activePaymentAttemptId !== input.id
          ) {
            return yield* paymentError(
              order.id,
              "Only the current Entry pack attempt can mark an order paid."
            );
          }
          yield* redeemClaims(order, input.id, input.paidAt, false);
          const paid = yield* markPaymentAttemptPaid(input);
          if (!paid)
            return yield* paymentError(
              order.id,
              "The Entry pack attempt is no longer pending."
            );
          return yield* setPaid(order, paid, input.paidAt);
        }).pipe(Effect.provide(services))
      ),
    markTerminal: (input) =>
      transaction(
        Effect.gen(function* () {
          const order = yield* lockOrder(input.orderId, "nothing");
          const [existing] = yield* readAttempt(order.id, input.id);
          if (!existing)
            return yield* paymentError(
              order.id,
              "The Entry pack attempt was not found."
            );
          if (
            isEndedUnpaidPaymentState(existing.state) ||
            existing.state === "paid"
          )
            return transition(existing, false);
          const terminalAt = yield* currentInstant;
          const terminal = yield* markPaymentAttemptTerminal({
            ...input,
            terminalAt,
            fromAttemptStates: input.fromAttemptStates ?? [
              "created",
              "pending",
            ],
          });
          if (!terminal) return transition(existing, false);
          yield* PromotionClaims.release({
            paymentAttemptId: terminal.id,
            releasedAt: terminalAt,
            releaseReason: input.failureCode,
          });
          yield* ReferralInvitationLedger.release({
            paymentAttemptId: terminal.id,
            releasedAt: terminalAt,
            releaseReason: input.failureCode,
          });
          if (
            order.paymentState === "pending" &&
            order.activePaymentAttemptId === terminal.id
          ) {
            yield* db
              .update(orders)
              .set({ paymentState: input.state, updatedAt: terminalAt })
              .where(eq(orders.id, order.id));
            yield* settlePassPurchase(order.id, undefined, {
              unconfirmedRenewalCharge: input.unconfirmedRenewalCharge,
            });
          }
          return transition(terminal, true);
        }).pipe(Effect.provide(services))
      ),
    fulfill,
    scheduleFulfillment: ({ orderId }) =>
      fulfill(orderId).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Entry pack fulfillment could not complete", {
            orderId,
            cause,
          })
        )
      ),
    startRecovery: Effect.fn("passPurchase.startRecovery")(function* ({
      paymentAttemptId,
      verifiedPaidAt,
      ...input
    }: Parameters<Handler["startRecovery"]>[0]) {
      const [pass] = yield* db
        .select({ product: passPurchases.product })
        .from(passPurchases)
        .where(eq(passPurchases.id, input.orderId));
      const verification = {
        ...input,
        id: paymentAttemptId,
        paidAt: verifiedPaidAt,
      };
      const recovered =
        pass?.product === "unlimited"
          ? yield* recoverUnlimited(
              input.orderId,
              paymentAttemptId,
              verification
            )
          : yield* transaction(recoverEntryPack(verification));
      yield* deliverRecovered(input.orderId, recovered);
    }, Effect.provide(services)),
    resumeRecovery: Effect.fn("entryPack.resumeRecovery")(function* ({
      orderId,
      paymentAttemptId,
    }: Parameters<Handler["resumeRecovery"]>[0]) {
      const [attempt] = yield* readAttempt(orderId, paymentAttemptId);
      if (attempt?.state !== "paid") return false;
      const [pass] = yield* db
        .select({ product: passPurchases.product })
        .from(passPurchases)
        .where(eq(passPurchases.id, orderId));
      if (pass?.product === "unlimited") {
        yield* deliverRecovered(
          orderId,
          yield* recoverUnlimited(orderId, paymentAttemptId)
        );
      } else if (attempt.refundState === "not_required") {
        yield* fulfill(orderId);
      }
      return true;
    }),
  } satisfies Handler;
});
