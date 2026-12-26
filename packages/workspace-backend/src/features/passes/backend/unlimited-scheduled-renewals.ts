import { randomBytes, randomUUID } from "node:crypto";
import {
  NexiCorrelationIdSchema,
  NexiOrderIdSchema,
  NexiService,
} from "@deskohub/nexi";
import { getReservationInvoiceBuyer } from "@deskohub/workspace-domain/features/accounting/reservation-invoice-buyer";
import {
  type OrderId,
  orderIdSchema,
} from "@deskohub/workspace-domain/features/order/order";
import { ambiguousPassDayHoldCode } from "@deskohub/workspace-domain/features/passes/pass-day-marker";
import { getUnlimitedPassPrice } from "@deskohub/workspace-domain/features/passes/pass-offer";
import { catalogCoffeeAmountMinor } from "@deskohub/workspace-domain/features/passes/pass-purchase-quote";
import { getCurrentWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import {
  moneyEquals,
  moneyWithValue,
} from "@deskohub/workspace-domain/shared/money/money";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import {
  currentInstant,
  type PlainDate,
  plainDateStringSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { Data, Effect, Predicate, Schema } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import {
  unlimitedRenewalAgreements as agreements,
  customerAccounts,
  unlimitedRenewalNotices as notices,
  orders,
  passPurchases,
  paymentAttempts,
  type UnlimitedRenewalProblem,
} from "../../../db/schema";
import { WorkspaceLockSections } from "../../../db/workspace-locks";
import {
  CustomerAccountSections,
  HeldCustomerAccount,
} from "../../account/backend/customer-account-sections";
import { CustomerDotyposAdapter } from "../../account/backend/customer-dotypos-adapter.service";
import { getSavedCardCustomerReference } from "../../account/backend/saved-card/saved-card-customer-reference";
import { AccountingDocumentSnapshots } from "../../accounting/accounting-document-snapshots";
import { workspaceAccountingSupplier } from "../../accounting/reservation-accounting-snapshot";
import { NexiAmountFromWorkspaceMoney } from "../../checkout/backend/payment/nexi-amount.codec";
import { nexiCurrencyOverride } from "../../checkout/backend/payment/nexi-currency";
import { OrderPaymentHandlers } from "../../checkout/backend/payment/order-payment-handlers.service";
import { makeDiscountCommitment } from "../../discounts/commitment";
import {
  hasUnlimitedPassFirstDayEnded,
  settlePassPurchase,
  unconfirmedRenewalChargeCode,
} from "./entry-pack-settlement";
import { readPassDesksToKeep } from "./pass-desks";
import { readUnlimitedPassDays } from "./settle-unlimited-pass-days";
import { readUnlimitedAutoRenewalDisclosure } from "./unlimited-auto-renewal";
import {
  claimRenewalOrder,
  endMissedRenewals,
} from "./unlimited-auto-renewal-ledger";
import {
  isRenewablePass,
  isRenewalAgreementOpen,
  renewalAmount,
  selectRenewingPasses,
} from "./unlimited-auto-renewals";
import { withUnlimitedPassCapacity } from "./unlimited-pass-capacity";
import {
  createUnlimitedPassHolds,
  reconfirmUnlimitedPassHolds,
  releaseUnlimitedPassDays,
} from "./unlimited-pass-holds";
import {
  findPendingUnlimitedRenewal,
  readUnlimitedPassRenewal,
  recordUnlimitedPassOrder,
} from "./unlimited-pass-orders";
import { renewalBilling } from "./unlimited-renewal-billing";
import { settleUnlimitedRenewalPayment } from "./unlimited-renewal-payment";

type RenewalAgreement = typeof agreements.$inferSelect;

/** Why a renewal wasn't charged at this try. */
class RenewalUnavailable extends Data.TaggedError("RenewalUnavailable")<{
  readonly problem: UnlimitedRenewalProblem;
}> {}

/**
 * A renewal is tried from midnight until this hour in Prague, before the
 * member's new day begins. Nobody is charged for a renewal during the day.
 */
const renewalWindowEndHour = 6;

/** Long enough for the next runs to finish bookings that one run left undone. */
const renewalHoldLifetime = { minutes: 30 } as const;

/** How long one run keeps starting renewals. The next run takes the rest. */
const startingBudget = { minutes: 2 } as const;

const inRenewalWindow = (now: Temporal.Instant, today: PlainDate) =>
  getCurrentWorkspaceDate(now).toString() === today &&
  now.toZonedDateTimeISO(workspaceSiteConstants.location.timeZone).hour <
    renewalWindowEndHour;

const problemOf = (error: Error): UnlimitedRenewalProblem => {
  if (error instanceof RenewalUnavailable) return error.problem;
  const tag = Predicate.hasProperty(error, "_tag") ? String(error._tag) : "";
  switch (tag) {
    case "UnlimitedPassCapacityUnavailable":
      return "desk-unavailable";
    case "UnlimitedPassAdmissionError":
      return "pass-changed";
    case "UnlimitedPassHoldsUnavailable":
    case "TimeoutError":
      return "dotypos-unavailable";
    default:
      return tag.startsWith("Dotypos") ? "dotypos-unavailable" : "other";
  }
};

/**
 * Gives up an order that was never charged, so the renewal can take another.
 * Its bookings are cancelled now if Dotypos answers, else by the pass
 * reconciliation.
 */
const abandonRenewalOrder = Effect.fn("abandonRenewalOrder")(function* (
  orderId: OrderId
) {
  const { db, transaction } = yield* WorkspaceDatabase;
  yield* Effect.gen(function* () {
    const purchase = yield* transaction(
      Effect.gen(function* () {
        yield* db
          .update(orders)
          .set({ paymentState: "expired", updatedAt: yield* currentInstant })
          .where(
            and(
              eq(orders.id, orderId),
              eq(orders.paymentState, "not_started"),
              isNull(orders.activePaymentAttemptId)
            )
          );
        yield* settlePassPurchase(orderId);
        const [ended] = yield* db
          .select()
          .from(passPurchases)
          .where(
            and(eq(passPurchases.id, orderId), eq(passPurchases.status, "void"))
          );
        return ended;
      })
    );
    if (purchase) yield* releaseUnlimitedPassDays(purchase);
  }).pipe(
    WorkspaceLockSections.passPurchaseFulfillment(orderId),
    WorkspaceLockSections.unlimitedPassRecovery(orderId)
  );
});

/**
 * Keeps the order an interrupted try left if its bookings can still be
 * finished, and gives it up otherwise. Runs before the account section, which
 * a pass's recovery section may not be entered from.
 */
const settleInterruptedOrder = Effect.fn("settleInterruptedRenewalOrder")(
  function* (orderId: OrderId) {
    const { db } = yield* WorkspaceDatabase;
    const now = yield* currentInstant;
    const [purchase] = yield* db
      .select({ holdsExpireAt: passPurchases.holdsExpireAt })
      .from(passPurchases)
      .where(
        and(
          eq(passPurchases.id, orderId),
          eq(passPurchases.status, "pending_payment")
        )
      );
    const days = yield* readUnlimitedPassDays(orderId);
    const canFinish =
      purchase?.holdsExpireAt &&
      Temporal.Instant.compare(now, purchase.holdsExpireAt) < 0 &&
      days.every(
        ({ reservationState, failureCode }) =>
          failureCode !== ambiguousPassDayHoldCode &&
          (reservationState === "held" || reservationState === "creating_hold")
      );
    if (!canFinish) yield* abandonRenewalOrder(orderId);
  }
);

/** Everything the charge needs, with the desk held in Dotypos for all days. */
const prepareRenewal = Effect.fn("prepareUnlimitedRenewal")(function* (
  today: PlainDate,
  agreementId: string
) {
  const { accountId, email } = yield* HeldCustomerAccount;
  const { db, transaction } = yield* WorkspaceDatabase;
  const now = yield* currentInstant;
  const [renewing] = yield* selectRenewingPasses(db).where(
    and(
      eq(agreements.id, agreementId),
      eq(agreements.accountId, accountId),
      eq(agreements.nextRenewalOn, today),
      isRenewalAgreementOpen,
      isNull(agreements.chargeStartedAt),
      isRenewablePass,
      eq(paymentAttempts.provider, "nexi"),
      eq(passPurchases.validUntil, today),
      eq(customerAccounts.dotyposCustomerId, orders.dotyposCustomerId)
    )
  );
  if (!renewing)
    return yield* new RenewalUnavailable({ problem: "pass-changed" });
  const { agreement, purchase, paidAttemptId, orderCustomerId } = renewing;
  const [reminder] = yield* db
    .select({ state: notices.state })
    .from(notices)
    .where(
      and(
        eq(notices.agreementId, agreementId),
        eq(notices.kind, "reminder"),
        eq(notices.renewalOn, today),
        eq(notices.state, "sent")
      )
    );
  if (!reminder)
    return yield* new RenewalUnavailable({ problem: "reminder-not-sent" });

  const [interrupted] = agreement.renewalOrderId
    ? yield* db
        .select()
        .from(passPurchases)
        .where(eq(passPurchases.id, agreement.renewalOrderId))
    : [];
  if (
    !interrupted &&
    (yield* findPendingUnlimitedRenewal(purchase.id, accountId, now))
  )
    return yield* new RenewalUnavailable({ problem: "checkout-open" });
  const selection = yield* readUnlimitedPassRenewal(
    purchase.id,
    accountId,
    now
  );
  if (!selection || selection.startDate !== today)
    return yield* new RenewalUnavailable({ problem: "pass-changed" });
  const disclosure = yield* readUnlimitedAutoRenewalDisclosure(purchase);
  if (
    !disclosure ||
    disclosure.termsHash !== agreement.termsHash ||
    !moneyEquals(disclosure.amount, renewalAmount(agreement))
  )
    return yield* new RenewalUnavailable({ problem: "terms-or-price-changed" });
  const previous = yield* (yield* AccountingDocumentSnapshots).findPassPurchase(
    paidAttemptId
  );
  if (
    previous?.product.kind !== "unlimited" ||
    previous.product.tier !== selection.tier ||
    Boolean(previous.coffeeAmountMinor) !== Boolean(purchase.unlimitedCoffee)
  )
    return yield* new RenewalUnavailable({ problem: "pass-changed" });
  const profile = yield* (yield* CustomerDotyposAdapter).readCustomerProfile(
    orderCustomerId
  );
  const billing = profile && renewalBilling(previous.billing, profile.billing);
  if (!profile || !billing)
    return yield* new RenewalUnavailable({ problem: "billing-incomplete" });
  const customerName = [profile.firstName, profile.lastName]
    .filter(Boolean)
    .join(" ");
  const buyer = getReservationInvoiceBuyer({ billing, customerName }) ?? {
    kind: "person" as const,
    legalName: customerName,
  };

  const customerReference = getSavedCardCustomerReference(accountId);
  const listed = yield* (yield* NexiService).listCustomerContracts({
    customerId: customerReference,
    correlationId: NexiCorrelationIdSchema.make(randomUUID()),
  });
  if (
    !listed.some(
      ({ contractId, contractType }) =>
        contractId === agreement.providerContractId &&
        contractType === "MIT_SCHEDULED"
    )
  )
    return yield* new RenewalUnavailable({ problem: "card-missing" });

  const product = { kind: "unlimited", tier: selection.tier } as const;
  const price = getUnlimitedPassPrice(product);
  const coffeeAmountMinor = catalogCoffeeAmountMinor(purchase.unlimitedCoffee);
  const quote = {
    product,
    discountableSubtotal: price,
    discountedSubtotal: price,
    totalDiscount: moneyWithValue(0, price),
    discounts: [],
  };
  const placeOrder = Effect.gen(function* () {
    const preferredDeskIds = yield* readPassDesksToKeep(purchase.id);
    if (selection.tier !== "open-space" && preferredDeskIds.length === 0)
      return yield* new RenewalUnavailable({ problem: "desk-unavailable" });
    const abandoned = yield* db
      .select({ id: passPurchases.id })
      .from(passPurchases)
      .where(
        and(
          eq(passPurchases.renewalAgreementId, agreementId),
          eq(passPurchases.validFrom, today),
          eq(passPurchases.status, "void")
        )
      );
    const orderId = orderIdSchema.make(randomUUID());
    const party = { accountId, customerId: orderCustomerId };
    return yield* withUnlimitedPassCapacity(
      {
        selection,
        startDate: Temporal.PlainDate.from(today),
        preferredDeskIds,
        abandonedOrderIds: new Set(abandoned.map(({ id }) => id)),
      },
      ({ days, pinnedDesk }) =>
        transaction(
          Effect.gen(function* () {
            if (pinnedDesk && !preferredDeskIds.includes(pinnedDesk.id))
              return yield* new RenewalUnavailable({
                problem: "desk-unavailable",
              });
            const createdAt = yield* currentInstant;
            const successor = yield* recordUnlimitedPassOrder({
              orderId,
              buyer: party,
              holder: party,
              createdAt,
              selection,
              locale: purchase.locale,
              renewsPassId: purchase.id,
              autoRenew: true,
              renewal: {
                agreementId,
                deskName: pinnedDesk?.name?.trim() || null,
                holdsExpireAt: createdAt.add(renewalHoldLifetime),
              },
              quote: {
                ...quote,
                ...(coffeeAmountMinor && { unlimitedCoffee: true as const }),
              },
              days: days.map((day) => ({
                ...day,
                serviceDate: plainDateStringSchema.make(
                  day.serviceDate.toString()
                ),
              })),
            });
            if (
              !(yield* claimRenewalOrder({
                agreementId,
                orderId,
                renewalOn: today,
              }))
            )
              return yield* new RenewalUnavailable({ problem: "pass-changed" });
            return successor;
          })
        )
    );
  });
  const next = interrupted ?? (yield* placeOrder);
  yield* createUnlimitedPassHolds(next);
  yield* reconfirmUnlimitedPassHolds(next);
  return {
    orderId: next.id,
    contractId: agreement.providerContractId,
    customerReference,
    amount: disclosure.amount,
    locale: purchase.locale,
    commitment: makeDiscountCommitment({
      product,
      firstServiceDate: today,
      applications: [],
    }),
    snapshot: {
      orderId: next.id,
      dotyposCustomerId: orderCustomerId,
      locale: purchase.locale,
      supplier: workspaceAccountingSupplier,
      buyer,
      billing,
      delivery: { email },
      product,
      serviceDate: today,
      quote,
      ...(coffeeAmountMinor !== null && { coffeeAmountMinor }),
    },
  };
});

/**
 * Admits the renewal's one charge and sends it once. The stored attempt is the
 * claim: a crash or a lost answer after it can still be a paid order, so only
 * the lookup at Nexi is repeated.
 */
const chargeRenewal = Effect.fn("chargeUnlimitedRenewal")(function* (
  today: PlainDate,
  prepared: Effect.Success<ReturnType<typeof prepareRenewal>>
) {
  const handler = (yield* OrderPaymentHandlers).byKind["pass-purchase"];
  const nexi = yield* NexiService;
  const { orderId, contractId, customerReference, amount, locale } = prepared;
  const currency = yield* nexiCurrencyOverride;
  const providerAmount = yield* Schema.encodeEffect(
    NexiAmountFromWorkspaceMoney
  )(currency ? { ...amount, currency } : amount);
  const startedAt = yield* currentInstant;
  if (!handler || !inRenewalWindow(startedAt, today))
    return yield* new RenewalUnavailable({ problem: "other" });
  const providerOrderId = NexiOrderIdSchema.make(
    `ur${randomBytes(8).toString("hex")}`
  );
  const attempt = yield* handler.admitProvider({
    orderId,
    locale,
    amount,
    provider: "nexi",
    providerOrderId,
    details: {
      approvedAfterAttemptId: null,
      recordConsent: Effect.void,
      commitment: prepared.commitment,
      renewal: { kind: "charged", providerContractId: contractId },
      snapshot: prepared.snapshot,
    },
  });
  yield* nexi
    .createMerchantInitiatedPayment({
      orderId: providerOrderId,
      contractId,
      customerReference,
      correlationId: NexiCorrelationIdSchema.make(randomUUID()),
      amount: providerAmount,
    })
    .pipe(
      Effect.catch(() =>
        Effect.logWarning("Scheduled payment needs reconciliation")
      )
    );
  return { orderId, providerOrderId, attemptId: attempt.id, amount, startedAt };
});

/**
 * Settles the charges already sent. One Nexi hasn't answered for when its
 * pass's first day is over can no longer give that pass, so it is written off:
 * the customer may buy a pass again, and a payment found later is refunded.
 */
const settleStartedCharges = Effect.fn("settleStartedRenewalCharges")(
  function* (input: { now: Temporal.Instant; limit: number }) {
    const { db } = yield* WorkspaceDatabase;
    const pending = yield* db
      .select({
        orderId: orders.id,
        attempt: paymentAttempts,
        startedAt: agreements.chargeStartedAt,
        pass: { tier: passPurchases.tier, validFrom: passPurchases.validFrom },
      })
      .from(agreements)
      .innerJoin(orders, eq(orders.id, agreements.renewalOrderId))
      .innerJoin(passPurchases, eq(passPurchases.id, orders.id))
      .innerJoin(
        paymentAttempts,
        eq(paymentAttempts.id, orders.activePaymentAttemptId)
      )
      .where(
        and(
          eq(orders.paymentState, "pending"),
          eq(paymentAttempts.provider, "nexi"),
          inArray(paymentAttempts.state, ["created", "pending"])
        )
      )
      .orderBy(asc(orders.updatedAt))
      .limit(input.limit);
    const handler = (yield* OrderPaymentHandlers).byKind["pass-purchase"];
    for (const { orderId, attempt, startedAt, pass } of pending) {
      if (!attempt.providerOrderId || !startedAt) continue;
      yield* settleUnlimitedRenewalPayment({
        orderId,
        attemptId: attempt.id,
        providerOrderId: NexiOrderIdSchema.make(attempt.providerOrderId),
        amount: {
          value: attempt.amountValue,
          currency: attempt.currency,
          exponent: attempt.amountExponent,
        },
        startedAt,
      }).pipe(
        Effect.flatMap((outcome) =>
          handler &&
          outcome === "pending" &&
          hasUnlimitedPassFirstDayEnded(pass, input.now)
            ? handler.markTerminal({
                orderId,
                id: attempt.id,
                state: "expired",
                failureCode: unconfirmedRenewalChargeCode,
              })
            : Effect.void
        ),
        Effect.catch(() =>
          Effect.logWarning("Scheduled payment remains unresolved")
        )
      );
      // Rotate inconclusive reads behind other pending orders on the next run.
      yield* db
        .update(orders)
        .set({ updatedAt: input.now })
        .where(
          and(
            eq(orders.id, orderId),
            eq(orders.paymentState, "pending"),
            eq(orders.activePaymentAttemptId, attempt.id)
          )
        );
    }
  }
);

const renewAgreement = Effect.fn("renewUnlimitedAgreement")(function* (
  today: PlainDate,
  { id, accountId, renewalOrderId }: RenewalAgreement
) {
  const { db } = yield* WorkspaceDatabase;
  const accounts = yield* CustomerAccountSections;
  const isStillDue = and(
    eq(agreements.id, id),
    eq(agreements.nextRenewalOn, today),
    isRenewalAgreementOpen,
    isNull(agreements.chargeStartedAt)
  );
  yield* db
    .update(agreements)
    .set({ renewalTriedAt: yield* currentInstant })
    .where(isStillDue);
  // Slow Dotypos reads end a try before the charge exists, never after.
  const settled = renewalOrderId
    ? settleInterruptedOrder(renewalOrderId).pipe(Effect.timeout("90 seconds"))
    : Effect.void;
  yield* settled.pipe(
    Effect.andThen(
      accounts.withActiveAccount(
        accountId,
        prepareRenewal(today, id).pipe(
          Effect.timeout("90 seconds"),
          Effect.flatMap((prepared) => chargeRenewal(today, prepared))
        ),
        { recheck: "active" }
      )
    ),
    Effect.flatMap(settleUnlimitedRenewalPayment),
    Effect.catch(
      Effect.fnUntraced(function* (error) {
        const problem = problemOf(error);
        yield* Effect.logWarning(
          "Scheduled Unlimited renewal could not complete",
          { agreementId: id, problem }
        );
        yield* db
          .update(agreements)
          .set({ renewalProblem: problem })
          .where(isStillDue);
      })
    )
  );
});

/**
 * One scheduler run. It settles the charges already sent, then tries each
 * renewal due today until the window closes. A renewal still uncharged by
 * then ends, and its customer and staff are told.
 */
export const runScheduledUnlimitedRenewals = Effect.fn(
  "runScheduledUnlimitedRenewals"
)(function* (input: {
  now: Temporal.Instant;
  limit: number;
  salesOpen: boolean;
}) {
  const { db, transaction } = yield* WorkspaceDatabase;
  const today = plainDateStringSchema.make(
    getCurrentWorkspaceDate(input.now).toString()
  );
  yield* settleStartedCharges(input);
  const inWindow = inRenewalWindow(input.now, today);
  yield* transaction(
    endMissedRenewals({ at: input.now, today, todayMissed: !inWindow })
  );
  if (!input.salesOpen || !inWindow) return;

  const due = yield* db
    .select()
    .from(agreements)
    .where(
      and(
        isRenewalAgreementOpen,
        isNotNull(agreements.currentPassId),
        eq(agreements.nextRenewalOn, today),
        isNull(agreements.chargeStartedAt)
      )
    )
    .orderBy(
      sql`${agreements.renewalTriedAt} asc nulls first`,
      asc(agreements.acceptedAt)
    );
  const startUntil = input.now.add(startingBudget);
  for (const agreement of due) {
    const now = yield* currentInstant;
    if (
      !inRenewalWindow(now, today) ||
      Temporal.Instant.compare(now, startUntil) >= 0
    )
      break;
    yield* renewAgreement(today, agreement);
  }
});
