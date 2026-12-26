import {
  customerLifecycle,
  type DotyposCustomerId,
  DotyposService,
} from "@deskohub/dotypos";
import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import type { CustomerProfileSave } from "@deskohub/workspace-customer-api";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import {
  defaultReservationBillingSelection,
  type ReservationBillingSelection,
} from "@deskohub/workspace-domain/features/accounting/reservation-billing-selection";
import {
  isEndedUnpaidPaymentState,
  type OrderId,
  orderIdSchema,
} from "@deskohub/workspace-domain/features/order/order";
import {
  getEntryPackLastUsableDate,
  getUnlimitedPassPrice,
} from "@deskohub/workspace-domain/features/passes/pass-offer";
import { passPurchaseQuoteCodec } from "@deskohub/workspace-domain/features/passes/pass-purchase-quote";
import type { UnlimitedAutoRenewalDisclosure } from "@deskohub/workspace-domain/features/passes/unlimited-auto-renewal";
import {
  getUnlimitedPassEndDate,
  type UnlimitedPassSelection,
  unlimitedPassRequiresEarlyStart,
  unlimitedPassSelectionSchema,
} from "@deskohub/workspace-domain/features/passes/unlimited-pass";
import { getCurrentWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { getWorkspaceAvailabilityRange } from "@deskohub/workspace-domain/features/reservation/workspace-availability";
import {
  currentInstant,
  type PlainDate,
  plainDateStringSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, eq, isNull } from "drizzle-orm";
import { Data, DateTime, Effect, Schema } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import {
  customerAccounts,
  type Order,
  passPurchases,
  unlimitedPassSupersessions,
} from "../../../db/schema";
import { WorkspaceLockSections } from "../../../db/workspace-locks";
import { CurrentCustomerAccount } from "../../account/backend/current-customer-account";
import {
  choosePassHolder,
  ensurePassHolderAccount,
  findPassHolderAccount,
  findPurchaseLoginEmail,
  type PassHolder,
} from "../../account/backend/customer-account-by-email";
import { CustomerAccountContactService } from "../../account/backend/customer-account-contact.service";
import { CustomerAccountSections } from "../../account/backend/customer-account-sections";
import type { CustomerAccountSession } from "../../account/backend/customer-authentication.service";
import { AccountingDocumentSnapshots } from "../../accounting/accounting-document-snapshots";
import {
  listPaymentSubmitDocuments,
  PaymentSubmitDocuments,
} from "../../checkout/backend/checkout/payment-submit-documents";
import { splitCustomerName } from "../../checkout/backend/reservation/dotypos-customer-policy";
import type { CanonicalPromotionCode } from "../../discounts/contracts";
import { DiscountService } from "../../discounts/discount.service";
import {
  carryDiscountCode,
  readReplacedOrderDiscountCode,
} from "./carried-discount-code";
import {
  canCustomerContinuePassPurchase,
  findOwnedPassPurchaseOrder,
  hasPassPurchasePaymentStarted,
} from "./entry-pack-order";
import {
  displayPassPurchasePrice,
  EntryPackPurchaseError,
  requirePassPurchasesEnabled,
} from "./entry-pack-purchase";
import { hasUnlimitedPassFirstDayEnded } from "./entry-pack-settlement";
import { readPassDesksToKeep } from "./pass-desks";
import { readUnlimitedPassDays } from "./settle-unlimited-pass-days";
import {
  offersUnlimitedAutoRenewal,
  readUnlimitedAutoRenewalDisclosure,
} from "./unlimited-auto-renewal";
import { hasRunningUnlimitedAutoRenewal } from "./unlimited-auto-renewals";
import { withUnlimitedPassCapacity } from "./unlimited-pass-capacity";
import {
  findUnfinishedUnlimitedDrafts,
  findUnlimitedPurchaseBeingPaid,
} from "./unlimited-pass-drafts";
import {
  attemptUnlimitedPassHolds,
  releaseUnlimitedPassDays,
} from "./unlimited-pass-holds";
import {
  findPendingUnlimitedRenewal,
  readUnlimitedPassRenewal,
  readUnlimitedPassSelection,
  recordUnlimitedPassOrder,
  UnlimitedPassAdmissionError,
} from "./unlimited-pass-orders";

type Purchase = typeof passPurchases.$inferSelect;
const sameSelection = Schema.toEquivalence(unlimitedPassSelectionSchema);

export const readUnlimitedCheckoutRenewal = Effect.fn(
  "readUnlimitedCheckoutRenewal"
)(
  function* (passId: OrderId, resumePending: boolean) {
    const account = yield* CurrentCustomerAccount;
    const session = yield* account.requireActive;
    const now = yield* currentInstant;
    const selection = yield* readUnlimitedPassRenewal(
      passId,
      session.accountId,
      now
    );
    if (!selection) return;
    const pendingOrderId = resumePending
      ? yield* findPendingUnlimitedRenewal(passId, session.accountId, now)
      : undefined;
    if (
      !pendingOrderId &&
      (yield* hasRunningUnlimitedAutoRenewal(passId, session.accountId, now))
    ) {
      return { kind: "in-progress" as const };
    }
    return { kind: "open" as const, selection, pendingOrderId };
  },
  Effect.catchTag("CustomerAccountAccessError", () => Effect.undefined)
);

class UnlimitedPassDraftVoided extends Data.TaggedError(
  "UnlimitedPassDraftVoided"
)<{ readonly blockingDates: readonly PlainDate[] }> {}

/** The buyer's abandoned purchases, to retire before this one takes places. */
class UnfinishedUnlimitedDrafts extends Data.TaggedError(
  "UnfinishedUnlimitedDrafts"
)<{ readonly orderIds: readonly OrderId[] }> {}

const rejectedHoldDates = (
  days: Effect.Success<ReturnType<typeof readUnlimitedPassDays>>
) =>
  days.flatMap((day) =>
    day.holdOutcome === "rejected" ? [day.serviceDate] : []
  );

// Only void drafts store this checkout outcome alongside the original quote.
const voidedDraftDetails = Schema.Struct({
  voidBlockingDates: Schema.optionalKey(Schema.Array(plainDateStringSchema)),
});

const readVoidedDraftDates = (purchase: Purchase) =>
  Schema.decodeUnknownEffect(voidedDraftDetails)(purchase.quote).pipe(
    Effect.flatMap(({ voidBlockingDates }) =>
      voidBlockingDates === undefined
        ? readUnlimitedPassDays(purchase.id).pipe(Effect.map(rejectedHoldDates))
        : Effect.succeed(voidBlockingDates)
    )
  );

const isVoidedUnlimitedDraft = ({
  order,
  purchase,
}: {
  readonly order: Pick<Order, "paymentState" | "activePaymentAttemptId">;
  readonly purchase: Pick<Purchase, "status">;
}) =>
  purchase.status === "void" &&
  order.activePaymentAttemptId === null &&
  (order.paymentState === "not_started" || order.paymentState === "expired");

/**
 * The Dotypos customer a pass names as its holder: the holder account's
 * linked one, else the current customer of the holder's email, else a new one
 * under the recipient's name. A customer whose record expired gets a new one.
 */
export const resolvePassHolderCustomer = Effect.fn("resolvePassHolderCustomer")(
  function* (
    input: PassHolder & {
      readonly email: string;
      readonly recipientName?: string;
    }
  ) {
    const { db } = yield* WorkspaceDatabase;
    const [holder] = yield* db
      .select({ customerId: customerAccounts.dotyposCustomerId })
      .from(customerAccounts)
      .where(
        and(
          eq(customerAccounts.id, input.accountId),
          isNull(customerAccounts.deletedAt)
        )
      );
    const unavailable = () =>
      new UnlimitedPassAdmissionError({ reason: "holder-unavailable" });
    if (!holder && input.newLoginEmail === undefined)
      return yield* unavailable();
    if (holder?.customerId) return holder.customerId;
    return yield* resolveCustomerByEmail(input).pipe(
      WorkspaceLockSections.customerEmail(input.email),
      Effect.flatMap((id) => (id ? Effect.succeed(id) : unavailable()))
    );
  }
);

const resolveCustomerByEmail = Effect.fnUntraced(function* (input: {
  readonly email: string;
  readonly recipientName?: string;
}) {
  const dotypos = yield* DotyposService;
  const lookup = Effect.gen(function* () {
    const found = yield* dotypos.findCustomer(
      { firstName: "", email: input.email },
      { lookupFields: ["email"] }
    );
    if (found._tag === "NotFound") return { kind: "none" as const };
    if (found._tag !== "Matched") return { kind: "unusable" as const };
    const lifecycle = customerLifecycle(
      found.customer,
      yield* DateTime.nowAsDate
    );
    return lifecycle === "active"
      ? { kind: "current" as const, id: found.customer.id }
      : { kind: "none" as const };
  });
  const existing = yield* lookup;
  if (existing.kind === "current") return existing.id;
  if (existing.kind === "unusable" || !input.recipientName) return undefined;
  const { firstName, lastName = "" } = splitCustomerName(input.recipientName);
  const created = yield* dotypos.createCustomer({
    email: input.email,
    firstName,
    lastName,
    addressLine1: "",
    addressLine2: "",
    city: "",
    zip: "",
    country: "",
    companyName: "",
    companyId: "",
    vatId: "",
  });
  if (created.id) return created.id;
  const reread = yield* lookup;
  return reread.kind === "current" ? reread.id : undefined;
});

const retireUnrecordedUnlimitedDraft = Effect.fn(
  "retireUnrecordedUnlimitedDraft"
)(function* (buyerAccountId: CustomerAccountId, orderId: OrderId) {
  const { db } = yield* WorkspaceDatabase;
  yield* db
    .insert(unlimitedPassSupersessions)
    .values({ buyerAccountId, orderId })
    .onConflictDoNothing();
});

type OwnedUnlimitedOrder = NonNullable<
  Effect.Success<ReturnType<typeof findOwnedPassPurchaseOrder>>
>;

/** Ends a draft nobody paid for. Undefined when it is no longer one. */
const voidUnpaidUnlimitedDraft = Effect.fnUntraced(function* (
  draft: OwnedUnlimitedOrder
) {
  if (!canCustomerContinuePassPurchase(draft.purchase)) return undefined;
  if (isVoidedUnlimitedDraft(draft)) return draft.purchase;
  if (hasPassPurchasePaymentStarted(draft.order)) return undefined;
  const { db } = yield* WorkspaceDatabase;
  const [voided] = yield* db
    .update(passPurchases)
    .set({ status: "void" })
    .where(
      and(
        eq(passPurchases.id, draft.purchase.id),
        eq(passPurchases.status, "pending_payment")
      )
    )
    .returning();
  return voided;
});

/**
 * Payment admission takes the same order section and refuses a void purchase,
 * so a draft is either retired or being paid, never both.
 */
const retireAbandonedUnlimitedDraft = Effect.fn(
  "retireAbandonedUnlimitedDraft"
)(function* (buyerAccountId: CustomerAccountId, orderId: OrderId) {
  const accounts = yield* CustomerAccountSections;
  yield* accounts.withActiveAccount(
    buyerAccountId,
    Effect.gen(function* () {
      const draft = yield* findOwnedPassPurchaseOrder(
        orderId,
        buyerAccountId,
        "unlimited"
      );
      if (!draft || !canCustomerContinuePassPurchase(draft.purchase)) return;
      const voided =
        draft.purchase.status === "void"
          ? draft.purchase
          : yield* voidUnpaidUnlimitedDraft(draft);
      if (!voided) return;
      // Days that stay booked still count as taken for the new purchase.
      yield* releaseUnlimitedPassDays(voided).pipe(
        Effect.catch((error) =>
          Effect.logWarning(
            "Abandoned Unlimited pass days need reconciliation",
            { error }
          )
        )
      );
    }),
    { passPurchaseOrderId: orderId }
  );
});

export type UnlimitedPassPurchaseInput = {
  readonly orderId: OrderId;
  readonly locale: Locale;
  readonly selection: UnlimitedPassSelection;
  readonly renewsPassId?: OrderId;
  readonly autoRenew?: true;
  readonly holderEmail?: string;
  readonly recipientName?: string;
  readonly buyerProfile?: CustomerProfileSave;
  readonly referralCode?: CanonicalPromotionCode;
  readonly supersedeOrderId?: OrderId;
  readonly supersedeOrderIds?: readonly OrderId[];
  /**
   * The order whose discount code this one takes over. Without it, the
   * latest recorded order this one replaces.
   */
  readonly discountCodeOrderId?: OrderId;
  readonly legacyPredecessorOrderIds?: readonly OrderId[];
  readonly continueFromHandoff?: true;
  readonly requireGiftRecipientName?: true;
};

const requireUnpaidUnlimitedOrder = Effect.fnUntraced(function* (
  entry: OwnedUnlimitedOrder | undefined
) {
  if (
    entry &&
    hasPassPurchasePaymentStarted(entry.order) &&
    !isVoidedUnlimitedDraft(entry)
  ) {
    return yield* new EntryPackPurchaseError({
      reason: "payment-in-progress",
      orderId: entry.order.id,
    });
  }
});

export const beginUnlimitedPassPurchase = Effect.fn(
  "beginUnlimitedPassPurchase"
)(function* (input: UnlimitedPassPurchaseInput) {
  yield* requirePassPurchasesEnabled();
  const current = yield* CurrentCustomerAccount;
  const session = yield* current.requireActive;
  const accounts = yield* CustomerAccountSections;
  const holderEmail = input.holderEmail?.trim().toLowerCase();
  const giftEmail =
    holderEmail && holderEmail !== session.email.toLowerCase()
      ? holderEmail
      : undefined;
  const requireGiftDetails =
    giftEmail &&
    input.requireGiftRecipientName &&
    input.recipientName === undefined
      ? Effect.fail(
          new EntryPackPurchaseError({ reason: "holder-unavailable" })
        )
      : Effect.void;
  const replacedOrderId = input.supersedeOrderId?.toLowerCase();
  const priorOrderIds = new Set(
    [replacedOrderId, ...(input.supersedeOrderIds ?? [])]
      .filter((id) => id !== undefined)
      .map((id) => orderIdSchema.make(id.toLowerCase()))
  );
  priorOrderIds.delete(orderIdSchema.make(input.orderId.toLowerCase()));
  const legacyPredecessorOrderIds = new Set(
    input.legacyPredecessorOrderIds?.map((id) => id.toLowerCase())
  );
  const retiredPredecessorOrderIds: OrderId[] = [];
  const outcome = yield* Effect.result(
    Effect.gen(function* () {
      if (
        input.autoRenew &&
        (!(yield* offersUnlimitedAutoRenewal(input.locale)) || giftEmail)
      ) {
        return yield* new EntryPackPurchaseError({ reason: "unavailable" });
      }
      if (input.continueFromHandoff && priorOrderIds.size > 0) {
        yield* accounts.withActiveAccount(
          session.accountId,
          findOwnedPassPurchaseOrder(
            input.orderId,
            session.accountId,
            "unlimited"
          ).pipe(Effect.flatMap(requireUnpaidUnlimitedOrder)),
          { passPurchaseOrderId: input.orderId }
        );
      }
      // A handoff appends the draft it replaces. Check it before earlier predecessors.
      const retirementOrder = input.continueFromHandoff
        ? [...priorOrderIds].reverse()
        : priorOrderIds;
      for (const priorOrderId of retirementOrder) {
        yield* accounts.withActiveAccount(
          session.accountId,
          Effect.gen(function* () {
            const prior = yield* findOwnedPassPurchaseOrder(
              priorOrderId,
              session.accountId,
              "unlimited"
            );
            // Shipped links did not label the edited draft in their predecessor list.
            if (
              prior &&
              !input.continueFromHandoff &&
              !legacyPredecessorOrderIds.has(priorOrderId) &&
              priorOrderId !== replacedOrderId &&
              isEndedUnpaidPaymentState(prior.order.paymentState) &&
              !isVoidedUnlimitedDraft(prior)
            ) {
              return;
            }
            yield* requireUnpaidUnlimitedOrder(prior);
            yield* requireGiftDetails;
            if (!prior) {
              yield* retireUnrecordedUnlimitedDraft(
                session.accountId,
                priorOrderId
              );
              retiredPredecessorOrderIds.push(priorOrderId);
              return;
            }
            const voided = yield* voidUnpaidUnlimitedDraft(prior);
            if (!voided) return;
            retiredPredecessorOrderIds.push(priorOrderId);
            yield* releaseUnlimitedPassDays(voided);
          }),
          { passPurchaseOrderId: priorOrderId }
        );
      }
      yield* requireGiftDetails;
      const retiredDraftIds = new Set<OrderId>();
      return yield* continueUnlimitedPassPurchase(
        input,
        session,
        giftEmail,
        retiredDraftIds,
        // Browser links list the latest order first, handoffs last.
        input.discountCodeOrderId
          ? [
              orderIdSchema.make(input.discountCodeOrderId.toLowerCase()),
              ...retirementOrder,
            ]
          : [...retirementOrder]
      ).pipe(
        Effect.tapErrorTag("UnfinishedUnlimitedDrafts", ({ orderIds }) =>
          Effect.forEach(
            orderIds,
            (id) => {
              retiredDraftIds.add(id);
              return retireAbandonedUnlimitedDraft(session.accountId, id);
            },
            { discard: true }
          )
        ),
        // Another tab can start a draft between the retirement and the retry.
        Effect.retry({
          times: 3,
          while: ({ _tag }) => _tag === "UnfinishedUnlimitedDrafts",
        }),
        Effect.catchTag("UnfinishedUnlimitedDrafts", () =>
          Effect.fail(
            new EntryPackPurchaseError({ reason: "purchase-conflict" })
          )
        )
      );
    })
  );
  return { outcome, retiredPredecessorOrderIds };
});

const continueUnlimitedPassPurchase = Effect.fn(
  "continueUnlimitedPassPurchase"
)(function* (
  input: UnlimitedPassPurchaseInput,
  session: CustomerAccountSession,
  giftEmail: string | undefined,
  retiredDraftIds: ReadonlySet<OrderId>,
  replacedOrderIds: readonly OrderId[]
) {
  const current = yield* CurrentCustomerAccount;
  const accounts = yield* CustomerAccountSections;
  const { db, transaction } = yield* WorkspaceDatabase;
  if (input.renewsPassId && giftEmail) {
    return yield* new UnlimitedPassAdmissionError({
      reason: "renewal-unavailable",
    });
  }

  yield* accounts.withActiveAccount(
    session.accountId,
    Effect.gen(function* () {
      const existing = yield* findOwnedPassPurchaseOrder(
        input.orderId,
        session.accountId,
        "unlimited"
      );
      let purchase: Purchase;
      if (existing) {
        if (!canCustomerContinuePassPurchase(existing.purchase)) {
          return yield* new EntryPackPurchaseError({
            reason: "payment-in-progress",
            orderId: existing.order.id,
          });
        }
        if (isVoidedUnlimitedDraft(existing)) {
          return yield* new UnlimitedPassDraftVoided({
            blockingDates: yield* readVoidedDraftDates(existing.purchase),
          });
        }
        if (input.continueFromHandoff)
          yield* requireUnpaidUnlimitedOrder(existing);
        const selection = readUnlimitedPassSelection(existing.purchase);
        const holderId = giftEmail
          ? yield* findPassHolderAccount(giftEmail)
          : session.accountId;
        if (
          existing.purchase.holderAccountId !== holderId ||
          existing.purchase.renewsPassId !== (input.renewsPassId ?? null) ||
          existing.purchase.autoRenew !== (input.autoRenew === true) ||
          !selection ||
          !sameSelection(selection, input.selection)
        ) {
          const replaceable =
            existing.order.paymentState === "not_started" &&
            !existing.order.activePaymentAttemptId &&
            existing.purchase.status === "pending_payment";
          return yield* new UnlimitedPassAdmissionError({
            reason: replaceable ? "draft-changed" : "purchase-conflict",
          });
        }
        if (hasPassPurchasePaymentStarted(existing.order)) {
          return yield* new EntryPackPurchaseError({
            reason: "payment-in-progress",
          });
        }
        purchase = existing.purchase;
      } else {
        const [superseded] = yield* db
          .select({ orderId: unlimitedPassSupersessions.orderId })
          .from(unlimitedPassSupersessions)
          .where(
            and(
              eq(unlimitedPassSupersessions.buyerAccountId, session.accountId),
              eq(unlimitedPassSupersessions.orderId, input.orderId)
            )
          );
        if (superseded) {
          return yield* new UnlimitedPassDraftVoided({ blockingDates: [] });
        }
        const now = yield* currentInstant;
        const today = getCurrentWorkspaceDate(now);
        const startDate = Temporal.PlainDate.from(input.selection.startDate);
        if (
          Temporal.PlainDate.compare(startDate, today) < 0 ||
          Temporal.PlainDate.compare(
            startDate,
            getWorkspaceAvailabilityRange(today.toString()).to
          ) > 0
        ) {
          return yield* new EntryPackPurchaseError({
            reason: "holds-unavailable",
          });
        }
        const renewsPassId = input.renewsPassId;
        const renewal = renewsPassId
          ? yield* readUnlimitedPassRenewal(
              renewsPassId,
              session.accountId,
              now
            )
          : undefined;
        if (renewsPassId && renewal?.startDate !== input.selection.startDate) {
          return yield* new UnlimitedPassAdmissionError({
            reason: "renewal-unavailable",
          });
        }
        if (
          renewsPassId &&
          (yield* hasRunningUnlimitedAutoRenewal(
            renewsPassId,
            session.accountId,
            now
          ))
        ) {
          return yield* new EntryPackPurchaseError({
            reason: "payment-in-progress",
          });
        }
        const preferredDeskIds = renewsPassId
          ? yield* readPassDesksToKeep(renewsPassId)
          : [];
        const contacts = yield* CustomerAccountContactService;
        const standing = yield* current.peek;
        let buyerCustomerId: DotyposCustomerId | undefined;
        if (standing.kind === "linked")
          buyerCustomerId = standing.account.dotyposCustomerId;
        else if (standing.kind === "unlinked" && input.buyerProfile) {
          buyerCustomerId = (yield* contacts.completeProfile(
            session,
            input.buyerProfile
          ))?.dotyposCustomerId;
        } else if (standing.kind === "unavailable")
          return yield* standing.failure;
        if (!buyerCustomerId) {
          return yield* new EntryPackPurchaseError({
            reason: "buyer-profile-required",
          });
        }
        const buyer = {
          accountId: session.accountId,
          customerId: buyerCustomerId,
        };
        const chosenHolder = giftEmail
          ? yield* choosePassHolder(giftEmail)
          : { accountId: session.accountId };
        if (!chosenHolder)
          return yield* new UnlimitedPassAdmissionError({
            reason: "holder-unavailable",
          });
        const holder = giftEmail
          ? {
              accountId: chosenHolder.accountId,
              customerId: yield* resolvePassHolderCustomer({
                ...chosenHolder,
                email: giftEmail,
                ...(input.recipientName && {
                  recipientName: input.recipientName,
                }),
              }),
            }
          : buyer;

        const { selection, locale, orderId, referralCode } = input;
        const beingPaid = yield* findUnlimitedPurchaseBeingPaid({
          buyerAccountId: buyer.accountId,
          holderAccountId: holder.accountId,
          validFrom: selection.startDate,
          validUntil: getUnlimitedPassEndDate(selection.startDate),
        });
        if (beingPaid) {
          return yield* new EntryPackPurchaseError({
            reason: "payment-in-progress",
            orderId: beingPaid,
          });
        }
        const drafts = yield* findUnfinishedUnlimitedDrafts(buyer.accountId);
        const orderIds = drafts.flatMap(({ id }) =>
          retiredDraftIds.has(id) ? [] : [id]
        );
        if (orderIds.length > 0)
          return yield* new UnfinishedUnlimitedDrafts({ orderIds });
        const product = { kind: "unlimited", tier: selection.tier } as const;
        const discounts = yield* DiscountService;
        const discountInput = {
          product,
          locale,
          bookedAt: now,
          dotyposCustomerId: buyerCustomerId,
          discountableSubtotal: getUnlimitedPassPrice(product),
          firstServiceDate: selection.startDate,
          lastServiceDate: selection.startDate,
          ...(referralCode !== undefined && { referralCode }),
        };
        const quote = yield* carryDiscountCode(
          yield* readReplacedOrderDiscountCode({
            buyerAccountId: buyer.accountId,
            product: "unlimited",
            orderIds: replacedOrderIds,
          }),
          {
            ...discountInput,
            baseQuote: yield* discounts.quote(discountInput),
          }
        );
        purchase = yield* withUnlimitedPassCapacity(
          { selection, startDate, preferredDeskIds },
          ({ days }) =>
            transaction(
              Effect.gen(function* () {
                const holderAccountId = giftEmail
                  ? yield* ensurePassHolderAccount(giftEmail)
                  : holder.accountId;
                if (!holderAccountId)
                  return yield* new UnlimitedPassAdmissionError({
                    reason: "holder-unavailable",
                  });
                return yield* recordUnlimitedPassOrder({
                  orderId,
                  buyer,
                  holder: { ...holder, accountId: holderAccountId },
                  locale,
                  createdAt: now,
                  selection,
                  ...(renewsPassId && { renewsPassId }),
                  ...(input.autoRenew && { autoRenew: input.autoRenew }),
                  quote: {
                    ...quote,
                    ...(selection.tier === "open-space" &&
                      selection.coffee && { unlimitedCoffee: true }),
                  },
                  days: days.map((day) => ({
                    ...day,
                    serviceDate: plainDateStringSchema.make(
                      day.serviceDate.toString()
                    ),
                  })),
                });
              })
            )
        ).pipe(
          // A delayed Continue checks this retirement under the same buyer lock.
          Effect.catchTag("UnlimitedPassCapacityUnavailable", (error) =>
            retireUnrecordedUnlimitedDraft(session.accountId, orderId).pipe(
              Effect.andThen(Effect.fail(error))
            )
          )
        );
      }

      return purchase;
    })
  );

  return yield* accounts.withActiveAccount(
    session.accountId,
    Effect.gen(function* () {
      const prepared = yield* findOwnedPassPurchaseOrder(
        input.orderId,
        session.accountId,
        "unlimited"
      );
      if (prepared && !canCustomerContinuePassPurchase(prepared.purchase)) {
        return yield* new EntryPackPurchaseError({
          reason: "payment-in-progress",
          orderId: prepared.order.id,
        });
      }
      if (prepared && isVoidedUnlimitedDraft(prepared)) {
        return yield* new UnlimitedPassDraftVoided({
          blockingDates: yield* readVoidedDraftDates(prepared.purchase),
        });
      }
      if (input.continueFromHandoff)
        yield* requireUnpaidUnlimitedOrder(prepared);
      if (prepared && hasPassPurchasePaymentStarted(prepared.order)) {
        return yield* new EntryPackPurchaseError({
          reason: "payment-in-progress",
        });
      }
      if (prepared?.purchase.status !== "pending_payment") {
        return yield* new EntryPackPurchaseError({
          reason: "holds-unavailable",
        });
      }
      const { purchase } = prepared;
      const closedBeforeHolds = hasUnlimitedPassFirstDayEnded(
        purchase,
        yield* currentInstant
      );
      const attempt = closedBeforeHolds
        ? undefined
        : yield* attemptUnlimitedPassHolds(purchase);
      const firstDayEnded =
        closedBeforeHolds ||
        hasUnlimitedPassFirstDayEnded(purchase, yield* currentInstant);
      if (!attempt && !firstDayEnded) return purchase;

      const failure = attempt?.failure;
      const days = yield* readUnlimitedPassDays(purchase.id);
      const rejectedDates = rejectedHoldDates(days);
      const blocked =
        failure?._tag === "UnlimitedPassHoldsUnavailable" &&
        failure.reason !== "unfinished";
      if (failure && !firstDayEnded && !blocked && rejectedDates.length === 0)
        return yield* failure;

      const now = yield* currentInstant;
      const expiredDates = days.flatMap((day) =>
        day.reservationHoldExpiresAt &&
        Temporal.Instant.compare(now, day.reservationHoldExpiresAt) >= 0
          ? [day.serviceDate]
          : []
      );
      const blockingDates = [
        ...new Set([
          ...rejectedDates,
          ...expiredDates,
          ...(firstDayEnded ? [purchase.validFrom] : []),
          ...(attempt?.blockingDates ?? []),
          ...(blocked ? (failure.blockingDates ?? []) : []),
        ]),
      ].sort();
      const quote = { ...purchase.quote, voidBlockingDates: blockingDates };
      const [voided] = yield* db
        .update(passPurchases)
        .set({ status: "void", quote })
        .where(
          and(
            eq(passPurchases.id, purchase.id),
            eq(passPurchases.status, "pending_payment")
          )
        )
        .returning();
      if (!voided) {
        return yield* failure ??
          new EntryPackPurchaseError({ reason: "holds-unavailable" });
      }
      yield* releaseUnlimitedPassDays(voided).pipe(
        Effect.catch((cause) =>
          Effect.logWarning(
            "Unlimited pass hold compensation needs reconciliation",
            { cause }
          )
        )
      );
      return yield* new UnlimitedPassDraftVoided({ blockingDates });
    }),
    { passPurchaseOrderId: input.orderId }
  );
});

const readUnlimitedPassBuyerDraft = Effect.fn("readUnlimitedPassBuyerDraft")(
  function* (orderId: OrderId) {
    const account = yield* CurrentCustomerAccount;
    const { accountId } = yield* account.requireActive;
    const order = yield* findOwnedPassPurchaseOrder(
      orderId,
      accountId,
      "unlimited"
    );
    if (!order) return undefined;
    const { purchase } = order;
    const selection = readUnlimitedPassSelection(purchase);
    return {
      ...order,
      selection,
      isGift: purchase.holderAccountId !== accountId,
      holderEmail:
        purchase.holderAccountId === accountId
          ? undefined
          : yield* findPurchaseLoginEmail(purchase.holderAccountId),
    };
  }
);

/**
 * Where an Unlimited checkout continues. A payable order carries what its
 * disclosure needs: whether the start asks for an early start, and the
 * renewal it authorizes.
 */
export const loadUnlimitedCheckoutContinuation = Effect.fn(
  "loadUnlimitedCheckoutContinuation"
)(function* (orderId: OrderId, mode: "draft" | "submitted" | "payment") {
  const draft = yield* readUnlimitedPassBuyerDraft(orderId).pipe(
    Effect.catchTag("CustomerAccountAccessError", () => Effect.undefined)
  );
  if (!draft) return undefined;
  const { order, purchase, selection, isGift, holderEmail, activeAttempt } =
    draft;
  const status = { kind: "status" as const, locale: purchase.locale };
  if (!selection || !canCustomerContinuePassPurchase(purchase)) return status;
  const renewal = yield* readUnlimitedAutoRenewalDisclosure(purchase);
  if (purchase.autoRenew && !renewal) return status;
  const priorPaymentAttemptId = order.activePaymentAttemptId;
  const now = yield* currentInstant;
  const payable =
    purchase.status === "pending_payment" &&
    purchase.holdsExpireAt &&
    Temporal.Instant.compare(now, purchase.holdsExpireAt) < 0;
  const base = {
    locale: purchase.locale,
    selection,
    holderEmail,
    renewsPassId: purchase.renewsPassId,
    ...(purchase.autoRenew && { autoRenew: true as const }),
  };
  if (
    mode === "submitted" &&
    ((priorPaymentAttemptId === null &&
      purchase.status === "pending_payment" &&
      order.paymentState === "not_started") ||
      isVoidedUnlimitedDraft(draft))
  )
    return { ...base, kind: "details" as const };
  if (!payable) return status;
  if (mode !== "payment") {
    return order.paymentState === "not_started"
      ? { ...base, kind: "details" as const }
      : status;
  }
  if (isGift && !holderEmail) return status;
  let billing: ReservationBillingSelection = defaultReservationBillingSelection;
  let coffeeAmountMinor: number | null | undefined;
  if (priorPaymentAttemptId) {
    if (
      !isEndedUnpaidPaymentState(order.paymentState) ||
      !activeAttempt ||
      activeAttempt.refundState !== "not_required" ||
      !isEndedUnpaidPaymentState(activeAttempt.state)
    ) {
      return status;
    }
    const documents = yield* AccountingDocumentSnapshots;
    const snapshot = yield* documents.findPassPurchase(priorPaymentAttemptId);
    if (!snapshot) return status;
    billing = snapshot.billing;
    coffeeAmountMinor = snapshot.coffeeAmountMinor ?? null;
  } else if (
    order.paymentState !== "not_started" ||
    hasUnlimitedPassFirstDayEnded(purchase, now)
  ) {
    return status;
  }
  const quote = yield* Schema.decodeEffect(passPurchaseQuoteCodec)(
    purchase.quote
  );
  return {
    ...base,
    kind: "pay" as const,
    payment: {
      billing,
      price: displayPassPurchasePrice(quote, coffeeAmountMinor),
      earlyStartRequired: unlimitedPassRequiresEarlyStart(
        purchase.validFrom,
        getCurrentWorkspaceDate(now),
        billing.purpose
      ),
      ...(renewal && { renewal }),
      ...(priorPaymentAttemptId && { priorPaymentAttemptId }),
      validFrom: purchase.validFrom,
      lastUsableDate: getEntryPackLastUsableDate(
        purchase.validUntil
      ).toString(),
    },
  };
});

/** The terms an Unlimited payment discloses before the buyer pays. */
export const readUnlimitedPassPaymentDisclosure = Effect.fn(
  "passes.readUnlimitedPassPaymentDisclosure"
)(function* (
  locale: Locale,
  earlyStartRequired: boolean,
  renewal?: UnlimitedAutoRenewalDisclosure
) {
  const documents = yield* (yield* PaymentSubmitDocuments).forLocale(locale);
  return {
    documents: listPaymentSubmitDocuments(documents),
    ...(earlyStartRequired && {
      earlyStartRequest: m.unlimitedPassEarlyStartConsent({}, { locale }),
    }),
    ...(renewal && { renewal }),
  };
});
