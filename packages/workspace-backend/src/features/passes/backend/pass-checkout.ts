import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { CustomerAccountAccessError } from "@deskohub/workspace-domain/features/account/customer-account";
import type { CanonicalPromotionCode } from "@deskohub/workspace-domain/features/discounts/contracts";
import { normalizeSubmittedPromotionCode } from "@deskohub/workspace-domain/features/discounts/promotion-code";
import {
  type OrderId,
  orderIdSchema,
} from "@deskohub/workspace-domain/features/order/order";
import {
  getPassPurchaseStatusPath,
  unlimitedCheckoutPredecessorLimit,
} from "@deskohub/workspace-domain/features/passes/pass-checkout";
import {
  type EntryPackProduct,
  getEntryPackLastUsableDate,
} from "@deskohub/workspace-domain/features/passes/pass-offer";
import { passPurchaseQuoteCodec } from "@deskohub/workspace-domain/features/passes/pass-purchase-quote";
import type { UnlimitedAutoRenewalDisclosure } from "@deskohub/workspace-domain/features/passes/unlimited-auto-renewal";
import {
  type UnlimitedPassSelection,
  unlimitedPassRequiresEarlyStart,
} from "@deskohub/workspace-domain/features/passes/unlimited-pass";
import { getCurrentWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import {
  currentInstant,
  plainDateStringSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { Effect, Option, Schema } from "effect";
import { logUnavailableFailure } from "../../../shared/answer-unavailable";
import { logAccountOutage } from "../../account/backend/account-outage";
import { CurrentCustomerAccount } from "../../account/backend/current-customer-account";
import { PaymentProviderError } from "../../checkout/backend/payment/payment-provider";
import {
  isCheckoutRefusal,
  logCheckoutRefusal,
} from "../../checkout/checkout-refusal";
import { findOrderKind } from "../../order/backend/order-kind";
import {
  findOwnedPassPurchaseOrder,
  hasPassPurchasePaymentStarted,
  readOwnedPassPurchaseStatusPath,
} from "./entry-pack-order";
import {
  beginEntryPackPurchase,
  displayPassPurchasePrice,
  EntryPackPurchaseError,
  failPassPurchase,
  payForEntryPack,
  repriceEntryPackPurchase,
} from "./entry-pack-purchase";
import {
  matchesPassCheckoutHandoff,
  type PassCheckoutHandoff,
  readPassCheckoutHandoff,
  sealPassCheckoutHandoff,
} from "./pass-checkout-handoff";
import { readUnlimitedAutoRenewalDisclosure } from "./unlimited-auto-renewal";
import {
  beginUnlimitedPassPurchase,
  type UnlimitedPassPurchaseInput,
} from "./unlimited-pass-purchase";

/**
 * Pass checkout: Continue, reprice and Pay for an Entry pack or an Unlimited
 * pass. Each step answers what the checkout shows next; its caller reads the
 * remembered referral and formats the disclosure in the buyer's language.
 */

type PassProductKind = "entry-pack" | "unlimited";

/** What a payment disclosure shows: its language, early start and renewal. */
export type PassCheckoutDisclosure = {
  readonly locale: Locale;
  readonly earlyStartRequired: boolean;
  readonly renewal?: UnlimitedAutoRenewalDisclosure;
};

/** A refused step answers as a checkout status instead of failing. */
type CheckoutRefusal =
  | {
      readonly status: "terms_changed";
      readonly disclosure: PassCheckoutDisclosure;
    }
  | {
      readonly status: "purchase_error";
      readonly reason: EntryPackPurchaseError["reason"];
      readonly replacedByNewerPurchase?: true;
      readonly paymentPageUnavailable?: true;
    }
  | { readonly status: "signed_out" };

const checkoutOutcome = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.catch((error): Effect.Effect<CheckoutRefusal, E> => {
      if (error instanceof EntryPackPurchaseError) {
        const {
          reason,
          locale,
          earlyStartRequired,
          renewal,
          replacedByNewerPurchase,
        } = error;
        return Effect.succeed(
          reason === "terms-changed" && locale
            ? {
                status: "terms_changed",
                disclosure: {
                  locale,
                  earlyStartRequired: earlyStartRequired ?? false,
                  ...(renewal && { renewal }),
                },
              }
            : {
                status: "purchase_error",
                reason,
                ...(replacedByNewerPurchase && { replacedByNewerPurchase }),
              }
        );
      }
      return error instanceof CustomerAccountAccessError
        ? Effect.as(logAccountOutage("signed_out", error), {
            status: "signed_out",
          })
        : Effect.fail(error);
    })
  );

const readCheckoutSubmissionHandoff = Effect.fn(
  "passes.readCheckoutSubmissionHandoff"
)(function* (handoffToken: string | undefined, productKind: PassProductKind) {
  if (!handoffToken) return undefined;
  const handoff = yield* readPassCheckoutHandoff(handoffToken);
  if (handoff?.product.kind !== productKind) {
    return yield* new EntryPackPurchaseError({ reason: "purchase-conflict" });
  }
  return handoff;
});

const issueUnlimitedCheckoutHandoff = Effect.fn(
  "passes.issueUnlimitedCheckoutHandoff"
)(function* (input: {
  readonly previous: PassCheckoutHandoff;
  readonly orderId: OrderId;
  readonly selection: UnlimitedPassSelection;
  readonly holderEmail?: string;
  readonly predecessorOrderIds: readonly OrderId[];
}) {
  const { buyerAccountId, referralCode } = input.previous;
  const token = yield* sealPassCheckoutHandoff({
    buyerAccountId,
    ...(referralCode && { referralCode }),
    orderId: input.orderId,
    product: { kind: "unlimited", selection: input.selection },
    predecessorOrderIds: input.predecessorOrderIds,
    ...(input.holderEmail && { holderEmail: input.holderEmail.toLowerCase() }),
  });
  return {
    token,
    orderId: input.orderId,
    predecessorOrderIds: input.predecessorOrderIds,
  };
});

const prepareUnlimitedCheckoutReplacement = Effect.fn(
  "passes.prepareUnlimitedCheckoutReplacement"
)(function* (
  input: Omit<
    Parameters<typeof issueUnlimitedCheckoutHandoff>[0],
    "predecessorOrderIds"
  >
) {
  const { previous, orderId } = input;
  const statusPath = yield* readOwnedPassPurchaseStatusPath(
    previous.orderId,
    previous.buyerAccountId,
    "unlimited"
  );
  if (statusPath) return { status: "status" as const, statusPath };
  if (
    previous.orderId.toLowerCase() === orderId.toLowerCase() ||
    (yield* findOrderKind(orderId))
  ) {
    return yield* new EntryPackPurchaseError({ reason: "purchase-conflict" });
  }
  const predecessorOrderIds = [
    ...new Set([
      ...(previous.predecessorOrderIds ?? []),
      orderIdSchema.make(previous.orderId.toLowerCase()),
    ]),
  ];
  if (predecessorOrderIds.length > unlimitedCheckoutPredecessorLimit) {
    return yield* new EntryPackPurchaseError({ reason: "purchase-conflict" });
  }
  // The browser saves the updated link before a request can create or retire holds.
  const handoff = yield* issueUnlimitedCheckoutHandoff({
    ...input,
    predecessorOrderIds,
  });
  return { status: "handoff_updated" as const, handoff };
});

/** The signed-in buyer, when the submitted buyer email is theirs. */
const requireSubmittingBuyer = Effect.fnUntraced(function* (
  buyerEmail: string
) {
  const account = yield* CurrentCustomerAccount;
  const session = yield* account.requireActive;
  return session.email.toLowerCase() === buyerEmail.toLowerCase()
    ? session
    : undefined;
});

export type BeginEntryPackCheckoutInput = Omit<
  Parameters<typeof beginEntryPackPurchase>[0],
  "referralCode" | "submittedCode"
> & {
  readonly buyerEmail: string;
  readonly handoffToken?: string;
  /** The referral the buyer's browser remembers. */
  readonly rememberedReferralCode?: CanonicalPromotionCode;
};

/** Continue for an Entry pack: creates the order or reuses it on retry. */
export const beginEntryPackCheckout = Effect.fn(
  "passes.beginEntryPackCheckout"
)(function* ({
  buyerEmail,
  handoffToken,
  rememberedReferralCode,
  ...details
}: BeginEntryPackCheckoutInput) {
  return yield* checkoutOutcome(
    Effect.gen(function* () {
      const session = yield* requireSubmittingBuyer(buyerEmail);
      if (!session) return { status: "signed_out" as const };
      const handoff = yield* readCheckoutSubmissionHandoff(
        handoffToken,
        "entry-pack"
      );
      if (handoff && !matchesPassCheckoutHandoff(handoff, details)) {
        return yield* new EntryPackPurchaseError({
          reason: "purchase-conflict",
        });
      }
      const referralCode = handoff?.referralCode ?? rememberedReferralCode;
      const purchase = yield* beginEntryPackPurchase({
        ...details,
        ...(referralCode && { referralCode }),
      });
      const owned = yield* findOwnedPassPurchaseOrder(
        purchase.id,
        session.accountId,
        "entry-pack"
      );
      if (!owned) return yield* failPassPurchase("created-order-missing");
      if (hasPassPurchasePaymentStarted(owned.order)) {
        return {
          status: "status" as const,
          statusPath: getPassPurchaseStatusPath(
            owned.purchase.locale,
            owned.order.id
          ),
        };
      }
      const quote = yield* Schema.decodeEffect(passPurchaseQuoteCodec)(
        purchase.quote
      );
      return {
        status: "ready" as const,
        product: {
          kind: "entry-pack" as const,
          tier: purchase.tier,
          size: purchase.entryCount,
        } satisfies EntryPackProduct,
        price: displayPassPurchasePrice(quote),
        validFrom: purchase.validFrom.toString(),
        lastUsableDate: getEntryPackLastUsableDate(
          purchase.validUntil
        ).toString(),
        disclosure: {
          locale: purchase.locale,
          earlyStartRequired: true,
        } satisfies PassCheckoutDisclosure,
      };
    })
  );
});

export type RepricePassCheckoutInput = {
  readonly orderId: OrderId;
  readonly productKind: PassProductKind;
  readonly displayedPriceFingerprint: string;
  readonly submittedCode?: string;
  readonly rememberedReferralCode?: CanonicalPromotionCode;
};

/** Reprices an unpaid pass with the submitted code, without paying. */
export const repricePassCheckout = Effect.fn("passes.repricePassCheckout")(
  function* (input: RepricePassCheckoutInput) {
    return yield* checkoutOutcome(
      Effect.gen(function* () {
        const submittedCode = Option.getOrUndefined(
          yield* normalizeSubmittedPromotionCode({
            submittedCode: input.submittedCode,
          })
        );
        const result = yield* repriceEntryPackPurchase({
          orderId: input.orderId,
          productKind: input.productKind,
          displayedPriceFingerprint: input.displayedPriceFingerprint,
          ...(submittedCode && { submittedCode }),
          ...(input.rememberedReferralCode && {
            referralCode: input.rememberedReferralCode,
          }),
        });
        return {
          status: result.status,
          price: displayPassPurchasePrice(result.quote),
        };
      }).pipe(
        Effect.catchTag("PromotionCodeUnavailableError", () =>
          Effect.succeed({ status: "code_unavailable" as const })
        )
      )
    );
  }
);

export type PayPassCheckoutInput = Parameters<typeof payForEntryPack>[0] & {
  readonly productKind: PassProductKind;
};

/** Pay: reconfirms the quote and the accepted terms, then starts payment. */
export const payPassCheckout = Effect.fn("passes.payPassCheckout")(function* (
  input: PayPassCheckoutInput
) {
  return yield* checkoutOutcome(
    Effect.gen(function* () {
      const result = yield* payForEntryPack(input);
      if (result.status === "pricing_changed") {
        return {
          status: result.status,
          price: displayPassPurchasePrice(
            result.quote,
            result.coffeeAmountMinor
          ),
        };
      }
      return result;
    }).pipe(
      Effect.catchIf(
        (error) =>
          error instanceof PaymentProviderError && error.pageCanBeAskedForAgain,
        (error) =>
          Effect.as(logUnavailableFailure("purchase_error", error), {
            status: "purchase_error" as const,
            reason: "unavailable" as const,
            paymentPageUnavailable: true as const,
          })
      )
    )
  );
});

export type BeginUnlimitedCheckoutInput = Omit<
  UnlimitedPassPurchaseInput,
  "referralCode" | "continueFromHandoff" | "requireGiftRecipientName"
> & {
  readonly buyerEmail: string;
  readonly handoffToken?: string;
  readonly rememberedReferralCode?: CanonicalPromotionCode;
};

/**
 * Continue for an Unlimited pass. It holds the days, retires the unpaid
 * orders it replaces, and on a checkout link answers a renewed link when
 * the days became unavailable.
 */
export const beginUnlimitedCheckout = Effect.fn(
  "passes.beginUnlimitedCheckout"
)(function* ({
  buyerEmail,
  handoffToken,
  rememberedReferralCode,
  ...input
}: BeginUnlimitedCheckoutInput) {
  return yield* checkoutOutcome(
    Effect.gen(function* () {
      const session = yield* requireSubmittingBuyer(buyerEmail);
      if (!session) return { status: "signed_out" as const };
      const handoff = yield* readCheckoutSubmissionHandoff(
        handoffToken,
        "unlimited"
      );
      if (handoff && (input.renewsPassId || input.autoRenew)) {
        return yield* new EntryPackPurchaseError({
          reason: "purchase-conflict",
        });
      }
      if (handoff && !matchesPassCheckoutHandoff(handoff, input)) {
        return yield* prepareUnlimitedCheckoutReplacement({
          ...input,
          previous: handoff,
        });
      }
      const referralCode = handoff?.referralCode ?? rememberedReferralCode;
      const {
        supersedeOrderId,
        supersedeOrderIds,
        legacyPredecessorOrderIds,
        ...details
      } = input;
      const predecessorOrderIds = handoff
        ? handoff.predecessorOrderIds
        : supersedeOrderIds;
      const { outcome, retiredPredecessorOrderIds } =
        yield* beginUnlimitedPassPurchase({
          ...details,
          ...(referralCode && { referralCode }),
          ...(handoff && { continueFromHandoff: true as const }),
          ...(!handoff && supersedeOrderId && { supersedeOrderId }),
          ...(!handoff &&
            legacyPredecessorOrderIds && {
              legacyPredecessorOrderIds,
            }),
          ...(predecessorOrderIds && {
            supersedeOrderIds: predecessorOrderIds,
          }),
        });
      const result = yield* checkoutOutcome(
        Effect.gen(function* () {
          const purchase = yield* Effect.fromResult(outcome);
          const quote = yield* Schema.decodeEffect(passPurchaseQuoteCodec)(
            purchase.quote
          );
          const renewal = yield* readUnlimitedAutoRenewalDisclosure(purchase);
          return {
            status: "ready" as const,
            selection: input.selection,
            ...(purchase.autoRenew && { autoRenew: true as const }),
            price: displayPassPurchasePrice(quote),
            validFrom: purchase.validFrom,
            lastUsableDate: getEntryPackLastUsableDate(
              purchase.validUntil
            ).toString(),
            disclosure: {
              locale: purchase.locale,
              earlyStartRequired: unlimitedPassRequiresEarlyStart(
                purchase.validFrom,
                getCurrentWorkspaceDate(yield* currentInstant)
              ),
              ...(renewal && { renewal }),
            } satisfies PassCheckoutDisclosure,
          };
        }).pipe(
          Effect.catchTag(
            "EntryPackPurchaseError",
            Effect.fnUntraced(function* (error: EntryPackPurchaseError) {
              if (error.reason !== "payment-in-progress") return yield* error;
              const statusPath = yield* readOwnedPassPurchaseStatusPath(
                error.orderId ?? input.orderId,
                session.accountId,
                "unlimited"
              );
              if (statusPath) return { status: "status" as const, statusPath };
              if (input.renewsPassId) {
                return {
                  status: "status" as const,
                  statusPath: `/${input.locale}/account/passes`,
                };
              }
              return yield* error;
            })
          ),
          Effect.catchTag(
            "UnlimitedPassCapacityUnavailable",
            ({ blockingDates }) =>
              Effect.succeed({
                status: "capacity_unavailable" as const,
                blockingDates: blockingDates.map((date) =>
                  plainDateStringSchema.make(date.toString())
                ),
              })
          ),
          Effect.catchTag("UnlimitedPassDraftVoided", ({ blockingDates }) =>
            Effect.succeed({
              status: "draft_voided" as const,
              blockingDates,
            })
          ),
          Effect.catchTag("UnlimitedPassAdmissionError", ({ reason }) =>
            Effect.succeed({ status: "purchase_error" as const, reason })
          )
        )
      ).pipe(
        Effect.catchIf(
          () => retiredPredecessorOrderIds.length > 0,
          (error) =>
            // The buyer's earlier orders are already retired, so the step
            // answers instead of failing.
            (isCheckoutRefusal(error)
              ? logCheckoutRefusal(error)
              : logUnavailableFailure("purchase_error", error)
            ).pipe(
              Effect.as({
                status: "purchase_error" as const,
                reason: "unavailable" as const,
              })
            )
        )
      );
      if (
        handoff &&
        (result.status === "capacity_unavailable" ||
          result.status === "draft_voided")
      ) {
        const retryHandoff = yield* issueUnlimitedCheckoutHandoff({
          ...input,
          previous: handoff,
          orderId: orderIdSchema.make(crypto.randomUUID()),
          predecessorOrderIds: (handoff.predecessorOrderIds ?? []).filter(
            (id) => !retiredPredecessorOrderIds.includes(id)
          ),
        });
        return {
          ...result,
          handoff: retryHandoff,
          retiredPredecessorOrderIds,
        };
      }
      return { ...result, retiredPredecessorOrderIds };
    })
  );
});
