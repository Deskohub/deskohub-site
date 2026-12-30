import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { isCardPaymentProvider } from "@deskohub/workspace-domain/features/checkout/payment-provider";
import { getPaymentAttemptAbandonmentCutoff } from "@deskohub/workspace-domain/features/checkout/provider-order-abandonment";
import {
  isEndedUnpaidPaymentState,
  type OrderId,
} from "@deskohub/workspace-domain/features/order/order";
import { getEntryPackPayPath } from "@deskohub/workspace-domain/features/passes/pass-checkout";
import { isEntryPackQuoteExpired } from "@deskohub/workspace-domain/features/passes/pass-offer";
import { getUnlimitedPassAccessDay } from "@deskohub/workspace-domain/features/passes/unlimited-pass-period";
import { getCurrentWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { maskEmailAddress } from "@deskohub/workspace-domain/shared/utils/email-address";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, eq, isNotNull, or } from "drizzle-orm";
import { Effect, Option } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { orders, passPurchases, paymentAttempts } from "../../../db/schema";
import { logAccountOutage } from "../../account/backend/account-outage";
import { CurrentCustomerAccount } from "../../account/backend/current-customer-account";
import { findPurchaseLoginEmail } from "../../account/backend/customer-account-by-email";
import {
  decidePaymentPageReopening,
  getPaymentPageToReopen,
} from "../../checkout/backend/checkout/reusable-payment-attempt";
import { LatePaymentVerificationService } from "../../checkout/backend/payment/late-payment-verification.service";
import { ProviderPaymentFinalizationService } from "../../checkout/backend/payment/provider-payment-finalization.service";
import { readEntryPackGiftState } from "./entry-pack-gift";
import { canCustomerContinuePassPurchase } from "./entry-pack-order";
import { hasPassQuoteExpired } from "./entry-pack-settlement";
import { findActiveUnlimitedAutoRenewal } from "./unlimited-auto-renewals";

const readOrderForViewer = Effect.fnUntraced(function* (
  orderId: OrderId,
  accountId: CustomerAccountId,
  viewer: "buyer" | "site"
) {
  const { db } = yield* WorkspaceDatabase;
  const [row] = yield* db
    .select({
      product: passPurchases.product,
      tier: passPurchases.tier,
      locale: passPurchases.locale,
      entryCount: passPurchases.entryCount,
      holderAccountId: passPurchases.holderAccountId,
      validFrom: passPurchases.validFrom,
      validUntil: passPurchases.validUntil,
      accessEndsOn: passPurchases.accessEndsOn,
      purchaseStatus: passPurchases.status,
      holdsExpireAt: passPurchases.holdsExpireAt,
      renewalAgreementId: passPurchases.renewalAgreementId,
      paidAt: orders.paidAt,
      paymentState: orders.paymentState,
      fulfillmentState: orders.fulfillmentState,
      attempt: {
        id: paymentAttempts.id,
        provider: paymentAttempts.provider,
        state: paymentAttempts.state,
        refundState: paymentAttempts.refundState,
        refundedAmountValue: paymentAttempts.refundedAmountValue,
        amountValue: paymentAttempts.amountValue,
        amountExponent: paymentAttempts.amountExponent,
        currency: paymentAttempts.currency,
        providerRedirectUrl: paymentAttempts.providerRedirectUrl,
        securityToken: paymentAttempts.securityToken,
        providerOrderCreatedAt: paymentAttempts.providerOrderCreatedAt,
        createdAt: paymentAttempts.createdAt,
      },
    })
    .from(passPurchases)
    .innerJoin(orders, eq(orders.id, passPurchases.id))
    .leftJoin(
      paymentAttempts,
      and(
        eq(paymentAttempts.id, orders.activePaymentAttemptId),
        eq(paymentAttempts.orderId, orders.id)
      )
    )
    .where(
      and(
        eq(orders.kind, "pass-purchase"),
        eq(passPurchases.id, orderId),
        viewer === "buyer"
          ? eq(passPurchases.buyerAccountId, accountId)
          : or(
              eq(passPurchases.buyerAccountId, accountId),
              and(
                eq(orders.paymentState, "complimentary"),
                eq(orders.fulfillmentState, "fulfilled"),
                eq(passPurchases.holderAccountId, accountId),
                isNotNull(passPurchases.giftClaimedAt)
              )
            )
      )
    );
  return row;
});

const verificationDeadline = "40 seconds";

export const loadEntryPackStatus = Effect.fn("loadEntryPackStatus")(function* (
  orderId: OrderId,
  viewer: "buyer" | "site" = "site"
) {
  const account = yield* CurrentCustomerAccount;
  const session = yield* account.requireActive.pipe(
    Effect.tapError((failure) => logAccountOutage("not_found", failure)),
    Effect.option
  );
  if (Option.isNone(session)) {
    const standing = yield* Effect.option(account.peek);
    const kind = Option.getOrUndefined(standing)?.kind;
    return kind === "signed-out" || kind === "deletion-pending"
      ? ({ status: "sign_in" } as const)
      : ({ status: "not_found" } as const);
  }

  const { accountId } = session.value;
  const stored = yield* readOrderForViewer(orderId, accountId, viewer);
  if (!stored) return { status: "not_found" } as const;

  const { paymentState, attempt } = stored;
  let observation: "no_activity" | "unknown" | undefined;
  let checkedPayment = false;
  let confirmedUnpaid = false;
  let declined = false;
  if (
    paymentState === "pending" &&
    attempt &&
    isCardPaymentProvider(attempt.provider)
  ) {
    const finalization = yield* ProviderPaymentFinalizationService;
    const result = yield* finalization
      .finalizePendingProviderPayment({
        orderId,
        paymentAttemptId: attempt.id,
        verificationDeadline,
      })
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Entry pack payment refresh failed", {
            cause,
          }).pipe(Effect.as(undefined))
        )
      );
    checkedPayment = true;
    if (result === "awaiting_payment") observation = "no_activity";
    if (result === "provider_verification_failed") observation = "unknown";
  } else if (
    isEndedUnpaidPaymentState(paymentState) &&
    attempt &&
    isCardPaymentProvider(attempt.provider) &&
    attempt.refundState === "not_required"
  ) {
    const verification = yield* LatePaymentVerificationService;
    const outcome = yield* verification.startRecoveryIfSettled({
      orderId,
      expectedPaymentAttemptId: attempt.id,
      verificationDeadline,
    });
    confirmedUnpaid = outcome === "confirmed_unpaid";
    declined = outcome === "declined";
    checkedPayment = true;
  }

  const row = checkedPayment
    ? yield* readOrderForViewer(orderId, accountId, viewer)
    : stored;
  if (!row) return { status: "not_found" } as const;

  const { tier, entryCount, validFrom, validUntil, paidAt } = row;
  const details = { orderId, tier, entryCount };
  const refund = row.attempt;
  if (
    refund?.refundState === "required" ||
    refund?.refundState === "refunded"
  ) {
    const value = refund.refundedAmountValue ?? 0;
    if (value >= refund.amountValue && refund.refundState === "refunded") {
      return { ...details, status: "refunded" } as const;
    }
    if (value > 0) {
      return {
        ...details,
        status: "partially_refunded",
        refunded: {
          value,
          currency: refund.currency,
          exponent: refund.amountExponent,
        },
        refundPending: refund.refundState === "required",
      } as const;
    }
    return {
      ...details,
      status: "refund_required",
      lateCapture: row.paymentState !== "paid",
    } as const;
  }
  if (row.paymentState === "complimentary") {
    if (
      row.fulfillmentState !== "fulfilled" ||
      row.purchaseStatus === "pending_payment" ||
      row.purchaseStatus === "void"
    ) {
      return { status: "not_found" } as const;
    }
    const cancelled = row.purchaseStatus === "cancelled";
    const canOpenAccess =
      entryCount === null &&
      row.holderAccountId === accountId &&
      (row.purchaseStatus === "active" ||
        (cancelled &&
          getUnlimitedPassAccessDay({
            validFrom,
            validUntil,
            accessEndsOn: row.accessEndsOn,
            status: row.purchaseStatus,
            date: getCurrentWorkspaceDate(yield* currentInstant),
          }) !== undefined));
    return {
      ...details,
      status: cancelled ? "grant_cancelled" : "granted",
      validFrom,
      validUntil: row.accessEndsOn ?? (cancelled ? validFrom : validUntil),
      canOpenAccess,
    } as const;
  }
  if (
    row.purchaseStatus === "cancelled" ||
    row.purchaseStatus === "withdrawn"
  ) {
    return { ...details, status: "cancelled" } as const;
  }
  if (row.paymentState === "paid" && paidAt) {
    if (entryCount === null && row.purchaseStatus === "void") {
      return { ...details, status: "failed" } as const;
    }
    if (entryCount === null && row.purchaseStatus === "pending_payment") {
      return { ...details, status: "checking" } as const;
    }
    const paid = {
      ...details,
      status: "paid",
      paidAt,
      validFrom,
      validUntil,
    } as const;
    if (row.holderAccountId === accountId) {
      const autoRenewal =
        entryCount === null
          ? yield* findActiveUnlimitedAutoRenewal(accountId, orderId)
          : undefined;
      return {
        ...paid,
        gift: false,
        ...(autoRenewal && { autoRenewal }),
      } as const;
    }

    const { invitation, claimed } = yield* readEntryPackGiftState(orderId);
    const email =
      viewer === "site"
        ? yield* findPurchaseLoginEmail(row.holderAccountId)
        : undefined;
    return {
      ...paid,
      gift: true,
      invitation,
      claimed,
      maskedHolderEmail: email ? maskEmailAddress(email) : undefined,
    } as const;
  }
  if (row.paymentState === "not_started") {
    const now = yield* currentInstant;
    const ended =
      row.purchaseStatus === "void" || hasPassQuoteExpired(now, row);
    if (ended) return { ...details, status: "expired" } as const;
    if (canCustomerContinuePassPurchase(row)) {
      return { ...details, status: "not_started" } as const;
    }
  }
  if (row.paymentState === "pending" || row.paymentState === "not_started") {
    const now = yield* currentInstant;
    const currentAttempt = row.attempt;
    const page =
      observation &&
      currentAttempt &&
      currentAttempt.id === attempt?.id &&
      decidePaymentPageReopening(currentAttempt, now, observation) === "open"
        ? getPaymentPageToReopen(currentAttempt, now)
        : undefined;
    return {
      ...details,
      status: "pending",
      ...(page &&
        "providerRedirectUrl" in page && {
          paymentPage: page.providerRedirectUrl,
        }),
    } as const;
  }
  const isSameAttempt = row.attempt?.id === attempt?.id;
  // Only a closed payment page allows another payment for the order; a
  // declined card is reason enough to say the payment failed.
  const priorConfirmed = confirmedUnpaid && isSameAttempt;
  const priorDeclined = declined && isSameAttempt;
  if (
    row.attempt &&
    isCardPaymentProvider(row.attempt.provider) &&
    !priorConfirmed &&
    !priorDeclined
  ) {
    return { ...details, status: "checking" } as const;
  }
  const now = yield* currentInstant;
  const quoteAvailable =
    entryCount === null
      ? row.purchaseStatus === "pending_payment" &&
        row.holdsExpireAt &&
        Temporal.Instant.compare(now, row.holdsExpireAt) < 0
      : !isEntryPackQuoteExpired(now, validUntil);
  let retryPath: string | undefined;
  if (
    priorConfirmed &&
    quoteAvailable &&
    canCustomerContinuePassPurchase(row)
  ) {
    retryPath =
      entryCount === null
        ? `/${row.locale}/passes/unlimited?order=${orderId}&step=pay`
        : getEntryPackPayPath(row.locale, orderId);
  }
  // Another card can still pay a declined order on its open payment page. The
  // provider doesn't always say when that page closed, so its window decides.
  const paymentPageOpen =
    priorDeclined &&
    row.attempt &&
    Temporal.Instant.compare(
      now,
      getPaymentAttemptAbandonmentCutoff(row.attempt)
    ) < 0;
  return {
    ...details,
    status:
      row.paymentState === "cancelled" || row.paymentState === "expired"
        ? row.paymentState
        : "failed",
    ...(paymentPageOpen && { paymentPageOpen }),
    ...(retryPath && {
      retryPath,
      ...(viewer === "buyer" &&
        row.attempt && { priorPaymentAttemptId: row.attempt.id }),
    }),
  } as const;
});

export type EntryPackStatus = Effect.Success<
  ReturnType<typeof loadEntryPackStatus>
>;
