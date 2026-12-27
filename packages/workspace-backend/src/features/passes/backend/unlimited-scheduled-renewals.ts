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
import { getUnlimitedPassPrice } from "@deskohub/workspace-domain/features/passes/pass-offer";
import { catalogCoffeeAmountMinor } from "@deskohub/workspace-domain/features/passes/pass-purchase-quote";
import { getUnlimitedPassEndDate } from "@deskohub/workspace-domain/features/passes/unlimited-pass";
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
import {
  and,
  asc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  lte,
} from "drizzle-orm";
import { Data, Effect, Schema } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import {
  unlimitedAutoRenewalAuthorizations as authorizations,
  customerAccounts,
  orders,
  passPurchases,
  paymentAttempts,
  unlimitedAutoRenewalReminderDeliveries as reminders,
} from "../../../db/schema";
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
import { getPassPurchasePriceFingerprint } from "./entry-pack-quote";
import { readPassDesksToKeep } from "./pass-desks";
import { readUnlimitedAutoRenewalDisclosure } from "./unlimited-auto-renewal";
import {
  eligibleUnlimitedRenewalSource,
  unlimitedRenewalIntentOpen,
} from "./unlimited-auto-renewals";
import { withUnlimitedPassCapacity } from "./unlimited-pass-capacity";
import {
  createUnlimitedPassHolds,
  reconfirmUnlimitedPassHolds,
} from "./unlimited-pass-holds";
import {
  findPendingUnlimitedRenewal,
  readUnlimitedPassRenewal,
  recordUnlimitedPassOrder,
} from "./unlimited-pass-orders";
import { renewalBilling } from "./unlimited-renewal-billing";
import { settleUnlimitedRenewalPayment } from "./unlimited-renewal-payment";

class RenewalUnavailable extends Data.TaggedError("RenewalUnavailable") {}

const dueRenewals = Effect.fnUntraced(function* (
  today: PlainDate,
  orderId?: OrderId
) {
  const { db } = yield* WorkspaceDatabase;
  return yield* db
    .select({
      purchase: passPurchases,
      authorization: authorizations,
      customerId: orders.dotyposCustomerId,
    })
    .from(authorizations)
    .innerJoin(
      paymentAttempts,
      eq(paymentAttempts.id, authorizations.paymentAttemptId)
    )
    .innerJoin(
      orders,
      and(
        eq(orders.id, paymentAttempts.orderId),
        eq(orders.activePaymentAttemptId, paymentAttempts.id)
      )
    )
    .innerJoin(passPurchases, eq(passPurchases.id, orders.id))
    .innerJoin(
      customerAccounts,
      eq(customerAccounts.id, passPurchases.buyerAccountId)
    )
    .innerJoin(
      reminders,
      and(
        eq(reminders.paymentAttemptId, authorizations.paymentAttemptId),
        eq(reminders.renewalOn, authorizations.nextRenewalOn),
        eq(reminders.state, "sent")
      )
    )
    .where(
      and(
        eligibleUnlimitedRenewalSource,
        unlimitedRenewalIntentOpen,
        eq(paymentAttempts.provider, "nexi"),
        eq(authorizations.nextRenewalOn, today),
        eq(passPurchases.validUntil, today),
        eq(customerAccounts.dotyposCustomerId, orders.dotyposCustomerId),
        isNotNull(authorizations.providerContractId),
        isNull(authorizations.scheduledOrderId),
        orderId ? eq(orders.id, orderId) : undefined
      )
    )
    .orderBy(asc(authorizations.acceptedAt));
});

const inRenewalWindow = (now: Temporal.Instant, today: PlainDate) => {
  const local = now.toZonedDateTimeISO(
    workspaceSiteConstants.location.timeZone
  );
  return (
    local.toPlainDate().toString() === today &&
    local.hour === 0 &&
    local.minute < 10
  );
};

const prepareRenewal = Effect.fn("prepareUnlimitedRenewal")(function* (
  today: PlainDate,
  sourceId: OrderId,
  orderId: OrderId
) {
  const { accountId, email } = yield* HeldCustomerAccount;
  const { db, transaction } = yield* WorkspaceDatabase;
  const [source] = yield* dueRenewals(today, sourceId);
  if (!source || source.purchase.buyerAccountId !== accountId) return;
  const { purchase, authorization, customerId } = source;
  const contractId = authorization.providerContractId;
  const now = yield* currentInstant;
  if (yield* findPendingUnlimitedRenewal(sourceId, accountId, now)) return;
  const selection = yield* readUnlimitedPassRenewal(sourceId, accountId, now);
  const disclosure = yield* readUnlimitedAutoRenewalDisclosure(purchase);
  const handler = (yield* OrderPaymentHandlers).byKind["pass-purchase"];
  if (
    !handler ||
    !contractId ||
    !selection ||
    selection.startDate !== today ||
    !disclosure ||
    disclosure.termsHash !== authorization.termsHash ||
    !moneyEquals(disclosure.amount, {
      value: authorization.amountValue,
      exponent: authorization.amountExponent,
      currency: authorization.currency,
    })
  )
    return yield* new RenewalUnavailable();
  const previous = yield* (yield* AccountingDocumentSnapshots).findPassPurchase(
    authorization.paymentAttemptId
  );
  if (
    previous?.product.kind !== "unlimited" ||
    previous.product.tier !== selection.tier ||
    Boolean(previous.coffeeAmountMinor) !== Boolean(purchase.unlimitedCoffee)
  )
    return yield* new RenewalUnavailable();
  const profile = yield* (yield* CustomerDotyposAdapter).readCustomerProfile(
    customerId
  );
  const billing = profile && renewalBilling(previous.billing, profile.billing);
  if (!profile || !billing) return yield* new RenewalUnavailable();
  const customerName = [profile.firstName, profile.lastName]
    .filter(Boolean)
    .join(" ");
  const buyer = getReservationInvoiceBuyer({ billing, customerName }) ?? {
    kind: "person" as const,
    legalName: customerName,
  };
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
  const preferredDeskIds = yield* readPassDesksToKeep(sourceId);
  if (selection.tier !== "open-space" && preferredDeskIds.length === 0)
    return yield* new RenewalUnavailable();
  const customerReference = getSavedCardCustomerReference(accountId);
  const nexi = yield* NexiService;
  const listed = yield* nexi.listCustomerContracts({
    customerId: customerReference,
    correlationId: NexiCorrelationIdSchema.make(randomUUID()),
  });
  if (
    !listed.some(
      (c) => c.contractId === contractId && c.contractType === "MIT_SCHEDULED"
    )
  )
    return yield* new RenewalUnavailable();
  const amount = disclosure.amount;
  const currency = yield* nexiCurrencyOverride;
  const providerAmount = yield* Schema.encodeEffect(
    NexiAmountFromWorkspaceMoney
  )(currency ? { ...amount, currency } : amount);
  const party = { accountId, customerId };
  const locale = purchase.locale;
  const next = yield* withUnlimitedPassCapacity(
    { selection, startDate: Temporal.PlainDate.from(today), preferredDeskIds },
    ({ days, pinnedDesk }) =>
      transaction(
        Effect.gen(function* () {
          if (pinnedDesk && !preferredDeskIds.includes(pinnedDesk.id))
            return yield* new RenewalUnavailable();
          const successor = yield* recordUnlimitedPassOrder({
            orderId,
            buyer: party,
            holder: party,
            createdAt: now,
            selection,
            locale,
            renewsPassId: sourceId,
            autoRenew: true,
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
          const [claim] = yield* db
            .update(authorizations)
            .set({ scheduledOrderId: orderId })
            .where(
              and(
                eq(
                  authorizations.paymentAttemptId,
                  authorization.paymentAttemptId
                ),
                eq(authorizations.providerContractId, contractId),
                eq(authorizations.nextRenewalOn, today),
                unlimitedRenewalIntentOpen,
                isNull(authorizations.scheduledOrderId)
              )
            )
            .returning({ id: authorizations.paymentAttemptId });
          if (!claim) return yield* new RenewalUnavailable();
          return successor;
        })
      )
  );
  yield* createUnlimitedPassHolds(next);
  yield* reconfirmUnlimitedPassHolds(next);
  const providerOrderId = NexiOrderIdSchema.make(
    `ur${randomBytes(8).toString("hex")}`
  );
  const beforeAdmission = yield* currentInstant;
  if (
    !inRenewalWindow(beforeAdmission, today) ||
    !next.holdsExpireAt ||
    Temporal.Instant.compare(beforeAdmission, next.holdsExpireAt) >= 0
  )
    return yield* new RenewalUnavailable();
  const [stillOpen] = yield* db
    .select({ id: authorizations.paymentAttemptId })
    .from(authorizations)
    .where(
      and(
        eq(authorizations.scheduledOrderId, orderId),
        unlimitedRenewalIntentOpen,
        eq(authorizations.nextRenewalOn, today),
        eq(authorizations.providerContractId, contractId)
      )
    );
  if (!stillOpen) return yield* new RenewalUnavailable();
  const attempt = yield* handler.admitProvider({
    orderId,
    locale,
    amount,
    provider: "nexi",
    providerOrderId,
    details: {
      approvedAfterAttemptId: null,
      recordConsent: Effect.void,
      commitment: makeDiscountCommitment({
        product,
        firstServiceDate: today,
        applications: [],
      }),
      renewal: {
        providerContractId: contractId,
        acceptedAt: authorization.acceptedAt,
        quoteFingerprint: getPassPurchasePriceFingerprint(
          quote,
          coffeeAmountMinor
        ),
        disclosure: {
          ...disclosure,
          nextRenewalOn: getUnlimitedPassEndDate(today),
        },
      },
      snapshot: {
        orderId,
        dotyposCustomerId: customerId,
        locale,
        supplier: workspaceAccountingSupplier,
        buyer,
        billing,
        delivery: { email },
        product,
        serviceDate: today,
        quote,
        ...(coffeeAmountMinor !== null && { coffeeAmountMinor }),
      },
    },
  });
  // The committed order and attempt above are the sole dispatch claim.
  // Even a lost response can represent a paid order. Only GET is repeated.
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
  return { orderId, providerOrderId, attemptId: attempt.id, amount };
});

export const runScheduledUnlimitedRenewals = Effect.fn(
  "runScheduledUnlimitedRenewals"
)(function* (input: {
  now: Temporal.Instant;
  limit: number;
  salesOpen: boolean;
}) {
  const { db } = yield* WorkspaceDatabase;
  const accounts = yield* CustomerAccountSections;
  const today = plainDateStringSchema.make(
    getCurrentWorkspaceDate(input.now).toString()
  );
  const pending = yield* db
    .select({ orderId: orders.id, attempt: paymentAttempts })
    .from(authorizations)
    .innerJoin(orders, eq(orders.id, authorizations.scheduledOrderId))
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
  for (const { orderId, attempt } of pending) {
    if (!attempt.providerOrderId) continue;
    yield* settleUnlimitedRenewalPayment({
      orderId,
      attemptId: attempt.id,
      providerOrderId: NexiOrderIdSchema.make(attempt.providerOrderId),
      amount: {
        value: attempt.amountValue,
        currency: attempt.currency,
        exponent: attempt.amountExponent,
      },
    }).pipe(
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
  if (!input.salesOpen) return;
  // The ten-minute scheduler may reconcile uncertain payments throughout
  // the day, but only its midnight run can initiate a new charge.
  if (!inRenewalWindow(input.now, today)) {
    // A missed dispatch is final. In particular, a later capacity change or
    // service restart must not turn a missed midnight into a daytime charge.
    const paidSource = db
      .select({ id: paymentAttempts.id })
      .from(paymentAttempts)
      .where(
        and(
          eq(paymentAttempts.id, authorizations.paymentAttemptId),
          eq(paymentAttempts.state, "paid")
        )
      );
    yield* db
      .update(authorizations)
      .set({ cancelledAt: input.now })
      .where(
        and(
          unlimitedRenewalIntentOpen,
          isNotNull(authorizations.providerContractId),
          isNull(authorizations.scheduledOrderId),
          lte(authorizations.nextRenewalOn, today),
          exists(paidSource)
        )
      );
    return;
  }
  for (const { purchase } of yield* dueRenewals(today)) {
    if (!inRenewalWindow(yield* currentInstant, today)) break;
    const orderId = orderIdSchema.make(randomUUID());
    yield* accounts
      .withActiveAccount(
        purchase.buyerAccountId,
        prepareRenewal(today, purchase.id, orderId),
        { recheck: "active" }
      )
      .pipe(
        Effect.flatMap((payment) =>
          payment ? settleUnlimitedRenewalPayment(payment) : Effect.void
        ),
        Effect.catch(() =>
          Effect.logWarning("Scheduled Unlimited renewal could not complete")
        )
      );
  }
});
