"use server";

import { Duration, Effect, Layer, Option, Schema, Struct } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import { CustomerAccountContactService } from "@/features/account/backend/customer-account-contact.service";
import { CustomerAccountSections } from "@/features/account/backend/customer-account-sections";
import { CustomerAccountAccessError } from "@/features/account/customer-account";
import { AccountingDocumentSnapshots } from "@/features/accounting/backend/accounting-document-snapshots";
import { AccountingSnapshotKeyService } from "@/features/accounting/backend/accounting-snapshot-key.service";
import { CheckoutAnalytics } from "@/features/checkout/backend/analytics/checkout-analytics.service";
import { checkoutSubmitDeadline } from "@/features/checkout/backend/checkout/checkout-submit-deadline";
import { LatePaymentVerificationService } from "@/features/checkout/backend/payment/late-payment-verification.service";
import { liveOrderPaymentHandlers } from "@/features/checkout/backend/payment/order-payment-handlers.service";
import { PaymentProvidersLive } from "@/features/checkout/backend/payment/payment-providers";
import { LegalEvidenceEventRepository } from "@/features/checkout/backend/repositories/legal-evidence-event.repository";
import { canonicalPromotionCodeSchema } from "@/features/discounts/contracts";
import { DiscountService } from "@/features/discounts/discount.service";
import { normalizeSubmittedPromotionCode } from "@/features/discounts/promotion-code";
import { WorkspaceFeatureFlagService } from "@/features/feature-flags/backend/workspace-feature-flag.service";
import { locales } from "@/features/i18n";
import { type OrderId, orderIdSchema } from "@/features/order";
import { findOrderKind } from "@/features/order/backend/order-kind";
import { ReferralService } from "@/features/referrals";
import { ReferralReleaseGateRequest } from "@/features/referrals/referral-release-gate.server";
import { RememberedReferral } from "@/features/referrals/remembered-referral.service";
import { GoogleCalendarWorkspaceLimitationsLive } from "@/features/reservation/backend/google-calendar-workspace-limitations.service";
import { WorkspaceReservationRepository } from "@/features/reservation/backend/workspace-reservation.repository";
import { getCurrentWorkspaceDate } from "@/features/reservation/reservation-date";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { SealedStateKeys } from "@/shared/backend/sealed-state-keys.service";
import { defineWorkspaceAction } from "@/shared/backend/workspace-action";
import { runWorkspaceEffectOrElse } from "@/shared/backend/workspace-effect";
import type { ResolveIssuedActionLocale } from "@/shared/utils/action-middleware/locale";
import { currentInstant, plainDateStringSchema } from "@/shared/utils/temporal";
import {
  findOwnedPassPurchaseOrder,
  hasPassPurchasePaymentStarted,
  readOwnedPassPurchaseOrderLocale,
  readOwnedPassPurchaseStatusPath,
} from "./backend/entry-pack-order";
import {
  beginEntryPackPurchase,
  displayPassPurchasePrice,
  EntryPackPurchaseError,
  getEntryPackPaymentDisclosure,
  payForEntryPack,
  repriceEntryPackPurchase,
} from "./backend/entry-pack-purchase";
import {
  matchesPassCheckoutHandoff,
  type PassCheckoutHandoff,
  readPassCheckoutHandoff,
  sealPassCheckoutHandoff,
} from "./backend/pass-checkout-handoff";
import { readUnlimitedAutoRenewalDisclosure } from "./backend/unlimited-auto-renewal";
import {
  beginUnlimitedPassPurchase,
  getUnlimitedPassPaymentDisclosure,
} from "./backend/unlimited-pass-purchase";
import { readUnlimitedPassStartDates } from "./backend/unlimited-pass-start-dates";
import {
  beginEntryPackCheckoutSchema,
  payEntryPackCheckoutSchema,
  repriceEntryPackCheckoutSchema,
} from "./entry-pack-checkout";
import { getEntryPackLastUsableDate } from "./pass-offer";
import {
  missingUnlimitedGiftRecipientName,
  unlimitedGiftRecipientNameSchema,
} from "./pass-purchase-details";
import { passPurchaseQuoteCodec } from "./pass-purchase-quote";
import { getPassPurchaseStatusPath } from "./routes";
import { unlimitedAutoRenewalAuthorizationSchema } from "./unlimited-auto-renewal";
import {
  type UnlimitedPassSelection,
  unlimitedPassRequiresEarlyStart,
  unlimitedPassSelectionSchema,
} from "./unlimited-pass";
import { unlimitedCheckoutPredecessorLimit } from "./unlimited-pass-checkout";

const unlimitedCheckoutPredecessorsSchema = Schema.Array(orderIdSchema).check(
  Schema.isMaxLength(unlimitedCheckoutPredecessorLimit)
);

const purchaseLayer = Layer.mergeAll(
  WorkspaceDatabase.Default,
  CurrentCustomerAccount.Live,
  CustomerAccountContactService.Live,
  CustomerAccountSections.Live,
  WorkspaceFeatureFlagService.Default,
  DiscountService.Live,
  RememberedReferral.Cookies.pipe(
    Layer.provide(
      Layer.mergeAll(ReferralService.Live, CurrentCustomerAccount.Live)
    )
  )
).pipe(Layer.provide(ReferralReleaseGateRequest));

const payLayer = Layer.mergeAll(
  purchaseLayer,
  AccountingDocumentSnapshots.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        WorkspaceDatabase.Default,
        AccountingSnapshotKeyService.Default
      )
    )
  ),
  liveOrderPaymentHandlers,
  LatePaymentVerificationService.Live,
  LegalEvidenceEventRepository.Default.pipe(
    Layer.provide(WorkspaceDatabase.Default)
  ),
  CheckoutAnalytics.Live,
  PaymentProvidersLive,
  WorkspaceDotyposLayer
);

const readActionOrder = Schema.decodeUnknownOption(
  Schema.Struct({ orderId: orderIdSchema })
);

const resolveIssuedLocale =
  (product: "entry-pack" | "unlimited"): ResolveIssuedActionLocale =>
  async (clientInput) => {
    const order = readActionOrder(clientInput);
    if (Option.isNone(order)) return undefined;

    return readOwnedPassPurchaseOrderLocale(order.value.orderId, product).pipe(
      Effect.provide(
        Layer.mergeAll(WorkspaceDatabase.Default, CurrentCustomerAccount.Live)
      ),
      runWorkspaceEffectOrElse("passes.action-order-locale", {
        boundary: "action",
        failureCode: "entry_pack_order_locale_unavailable",
        orElse: () => undefined,
      })
    );
  };

const readReferralCode = Effect.gen(function* () {
  const remembered = yield* RememberedReferral;
  return Option.getOrUndefined(
    Schema.decodeUnknownOption(canonicalPromotionCodeSchema)(
      yield* remembered.code
    )
  );
});

const readCheckoutSubmissionHandoff = Effect.fn(
  "passes.readCheckoutSubmissionHandoff"
)(function* (
  handoffToken: string | undefined,
  productKind: "entry-pack" | "unlimited"
) {
  if (!handoffToken) return undefined;
  const handoff = yield* readPassCheckoutHandoff(handoffToken).pipe(
    Effect.provide(SealedStateKeys.Default)
  );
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
  }).pipe(Effect.provide(SealedStateKeys.Default));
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

const purchaseFailure = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  product: "entry-pack" | "unlimited" = "entry-pack"
) =>
  effect.pipe(
    Effect.catchIf(
      (error): error is E & EntryPackPurchaseError =>
        error instanceof EntryPackPurchaseError,
      ({ reason, locale, earlyStartRequired, renewal }) =>
        Effect.succeed(
          reason === "terms-changed" && locale
            ? {
                status: "terms_changed" as const,
                disclosure:
                  product === "entry-pack"
                    ? getEntryPackPaymentDisclosure(
                        locale,
                        earlyStartRequired ?? false
                      )
                    : getUnlimitedPassPaymentDisclosure(
                        locale,
                        earlyStartRequired ?? false,
                        renewal
                      ),
              }
            : { status: "purchase_error" as const, reason }
        )
    ),
    Effect.catchIf(
      (error): error is typeof error & CustomerAccountAccessError =>
        error instanceof CustomerAccountAccessError,
      () => Effect.succeed({ status: "signed_out" as const })
    )
  );

const beginAction = defineWorkspaceAction(
  {
    operation: "passes.begin-entry-pack-checkout",
    schema: (locale) =>
      Schema.toStandardSchemaV1(beginEntryPackCheckoutSchema(locale)),
    deadline: checkoutSubmitDeadline,
    logInput: false,
  },
  (input) =>
    purchaseFailure(
      Effect.gen(function* () {
        const account = yield* CurrentCustomerAccount;
        const session = yield* account.requireActive;
        if (session.email.toLowerCase() !== input.buyerEmail.toLowerCase()) {
          return { status: "signed_out" as const };
        }
        const handoff = yield* readCheckoutSubmissionHandoff(
          input.handoffToken,
          "entry-pack"
        );
        if (handoff && !matchesPassCheckoutHandoff(handoff, input)) {
          return yield* new EntryPackPurchaseError({
            reason: "purchase-conflict",
          });
        }
        const referralCode = handoff?.referralCode ?? (yield* readReferralCode);
        const { handoffToken: _, ...details } = input;
        const purchase = yield* beginEntryPackPurchase({
          ...details,
          ...(referralCode && { referralCode }),
        });
        const owned = yield* findOwnedPassPurchaseOrder(
          purchase.id,
          session.accountId,
          "entry-pack"
        );
        if (!owned) {
          return yield* new EntryPackPurchaseError({ reason: "unavailable" });
        }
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
          },
          price: displayPassPurchasePrice(quote),
          validFrom: purchase.validFrom.toString(),
          lastUsableDate: getEntryPackLastUsableDate(
            purchase.validUntil
          ).toString(),
          disclosure: getEntryPackPaymentDisclosure(purchase.locale),
        };
      })
    ).pipe(Effect.provide(purchaseLayer))
);

const makeRepriceAction = (productKind: "entry-pack" | "unlimited") =>
  defineWorkspaceAction(
    {
      operation: `passes.reprice-${productKind}-checkout`,
      resolveIssuedLocale: resolveIssuedLocale(productKind),
      schema: Schema.toStandardSchemaV1(repriceEntryPackCheckoutSchema),
      deadline: checkoutSubmitDeadline,
      logInput: false,
    },
    (input) =>
      purchaseFailure(
        Effect.gen(function* () {
          const referralCode = yield* readReferralCode;
          const submittedCode = Option.getOrUndefined(
            yield* normalizeSubmittedPromotionCode({
              submittedCode: input.submittedCode,
            })
          );
          const result = yield* repriceEntryPackPurchase({
            orderId: input.orderId,
            productKind,
            displayedPriceFingerprint: input.displayedPriceFingerprint,
            ...(submittedCode && { submittedCode }),
            ...(referralCode && { referralCode }),
          });
          return {
            status: result.status,
            price: displayPassPurchasePrice(result.quote),
          };
        }).pipe(
          Effect.catchTag("PromotionCodeUnavailableError", () =>
            Effect.succeed({ status: "code_unavailable" as const })
          )
        ),
        productKind
      ).pipe(Effect.provide(purchaseLayer))
  );

const makePayAction = (productKind: "entry-pack" | "unlimited") =>
  defineWorkspaceAction(
    {
      operation: `passes.pay-${productKind}`,
      resolveIssuedLocale: resolveIssuedLocale(productKind),
      schema: Schema.toStandardSchemaV1(
        Schema.Struct({
          ...payEntryPackCheckoutSchema.fields,
          unlimitedEarlyStartAccepted: Schema.optionalKey(Schema.Boolean),
          renewalAuthorization: Schema.optionalKey(
            unlimitedAutoRenewalAuthorizationSchema
          ),
        })
      ),
      deadline: checkoutSubmitDeadline,
      logInput: false,
    },
    (input) =>
      purchaseFailure(
        Effect.gen(function* () {
          const result = yield* payForEntryPack({ ...input, productKind });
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
        }),
        productKind
      ).pipe(Effect.provide(payLayer))
  );

const repriceAction = makeRepriceAction("entry-pack");
const payAction = makePayAction("entry-pack");
const repriceUnlimitedAction = makeRepriceAction("unlimited");
const payUnlimitedAction = makePayAction("unlimited");

const unlimitedPurchaseLayer = Layer.mergeAll(
  purchaseLayer,
  WorkspaceDotyposLayer,
  WorkspaceDatabaseAdvisoryLock.Default,
  GoogleCalendarWorkspaceLimitationsLive,
  WorkspaceReservationRepository.Default.pipe(
    Layer.provide(WorkspaceDatabase.Default)
  )
);

const beginUnlimitedAction = defineWorkspaceAction(
  {
    operation: "passes.begin-unlimited-checkout",
    schema: (locale) =>
      Schema.toStandardSchemaV1(
        Schema.Struct({
          ...Struct.omit(beginEntryPackCheckoutSchema(locale).fields, [
            "product",
          ]),
          selection: unlimitedPassSelectionSchema,
          renewsPassId: Schema.optionalKey(orderIdSchema),
          autoRenew: Schema.optionalKey(Schema.Literal(true)),
          recipientName: Schema.optionalKey(
            unlimitedGiftRecipientNameSchema(locale)
          ),
          supersedeOrderId: Schema.optionalKey(orderIdSchema),
          supersedeOrderIds: Schema.optionalKey(
            unlimitedCheckoutPredecessorsSchema
          ),
          legacyPredecessorOrderIds: Schema.optionalKey(
            unlimitedCheckoutPredecessorsSchema
          ),
        }).check(
          Schema.makeFilter((input) =>
            input.holderEmail?.toLowerCase() === input.buyerEmail.toLowerCase()
              ? undefined
              : missingUnlimitedGiftRecipientName(input, locale)
          )
        )
      ),
    deadline: Duration.seconds(180),
    logInput: false,
  },
  (input) =>
    purchaseFailure(
      Effect.gen(function* () {
        const account = yield* CurrentCustomerAccount;
        const session = yield* account.requireActive;
        if (session.email.toLowerCase() !== input.buyerEmail.toLowerCase()) {
          return { status: "signed_out" as const };
        }
        const handoff = yield* readCheckoutSubmissionHandoff(
          input.handoffToken,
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
        const referralCode = handoff?.referralCode ?? (yield* readReferralCode);
        const {
          handoffToken: _,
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
        const result = yield* purchaseFailure(
          Effect.gen(function* () {
            const purchase = yield* Effect.fromResult(outcome);
            const quote = yield* Schema.decodeEffect(passPurchaseQuoteCodec)(
              purchase.quote
            );
            return {
              status: "ready" as const,
              selection: input.selection,
              ...(purchase.autoRenew && { autoRenew: true as const }),
              price: displayPassPurchasePrice(quote),
              validFrom: purchase.validFrom,
              lastUsableDate: getEntryPackLastUsableDate(
                purchase.validUntil
              ).toString(),
              disclosure: getUnlimitedPassPaymentDisclosure(
                purchase.locale,
                unlimitedPassRequiresEarlyStart(
                  purchase.validFrom,
                  getCurrentWorkspaceDate(yield* currentInstant)
                ),
                readUnlimitedAutoRenewalDisclosure(purchase)
              ),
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
                if (!statusPath) return yield* error;
                return { status: "status" as const, statusPath };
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
          ),
          "unlimited"
        ).pipe(
          Effect.catchIf(
            () => retiredPredecessorOrderIds.length > 0,
            (error) =>
              Effect.logWarning(
                "Unlimited pass Continue failed after retirement",
                {
                  error,
                }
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
      }),
      "unlimited"
    ).pipe(Effect.provide(unlimitedPurchaseLayer))
);

const unlimitedAvailabilityAction = defineWorkspaceAction(
  {
    operation: "passes.unlimited-start-dates",
    schema: Schema.toStandardSchemaV1(
      Schema.Struct({
        locale: Schema.Literals(locales),
        startsOn: Schema.optionalKey(plainDateStringSchema),
        supersedeOrderId: Schema.optionalKey(orderIdSchema),
        supersedeOrderIds: Schema.optionalKey(
          Schema.Array(orderIdSchema).check(
            Schema.isMaxLength(unlimitedCheckoutPredecessorLimit + 1)
          )
        ),
      })
    ),
    deadline: Duration.seconds(18),
    logInput: false,
  },
  Effect.fnUntraced(function* (input: {
    readonly startsOn?: typeof plainDateStringSchema.Type;
    readonly supersedeOrderId?: OrderId;
    readonly supersedeOrderIds?: readonly OrderId[];
  }) {
    const flags = yield* WorkspaceFeatureFlagService;
    if (!(yield* flags.isEnabled("cowork_passes")))
      return { status: "unavailable" as const };
    const predecessorOrderIds = new Set(input.supersedeOrderIds);
    if (input.supersedeOrderId) predecessorOrderIds.add(input.supersedeOrderId);
    const actor = yield* CurrentCustomerAccount;
    const session = predecessorOrderIds.size
      ? yield* actor.requireActive.pipe(
          Effect.catchTag("CustomerAccountAccessError", () => Effect.undefined)
        )
      : undefined;
    return yield* readUnlimitedPassStartDates({
      ...(input.startsOn && { startsOn: input.startsOn }),
      ...(session && {
        buyerAccountId: session.accountId,
        predecessorOrderIds,
      }),
    });
  }, Effect.provide(unlimitedPurchaseLayer))
);

export const beginEntryPackCheckout: typeof beginAction = async (...args) =>
  await beginAction(...args);
export const repriceEntryPackCheckout: typeof repriceAction = async (...args) =>
  await repriceAction(...args);
export const payEntryPackCheckout: typeof payAction = async (...args) =>
  await payAction(...args);
export const beginUnlimitedCheckout: typeof beginUnlimitedAction = async (
  ...args
) => await beginUnlimitedAction(...args);
export const repriceUnlimitedCheckout: typeof repriceUnlimitedAction = async (
  ...args
) => await repriceUnlimitedAction(...args);
export const payUnlimitedCheckout: typeof payUnlimitedAction = async (
  ...args
) => await payUnlimitedAction(...args);
export const getUnlimitedCheckoutAvailability: typeof unlimitedAvailabilityAction =
  async (...args) => await unlimitedAvailabilityAction(...args);
