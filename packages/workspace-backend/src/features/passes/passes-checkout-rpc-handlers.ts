import { customerProfileSchemas } from "@deskohub/workspace-customer-api";
import { reservationBillingSelectionSchema } from "@deskohub/workspace-domain/features/accounting/reservation-billing-selection";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { canonicalPromotionCodeSchema } from "@deskohub/workspace-domain/features/discounts/contracts";
import {
  type OrderId,
  orderIdSchema,
} from "@deskohub/workspace-domain/features/order/order";
import { positiveMoneyCodec } from "@deskohub/workspace-domain/shared/money/money";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  PassCheckoutRefused,
  type PassCheckoutRequests,
  PassesCheckoutRpcs,
  RequirePassPageHost,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Predicate, Schema } from "effect";
import { answerFailure } from "../../shared/answer-unavailable";
import { publishQueuePublications } from "../../shared/backend/queue/collected-queue-publisher";
import { ConfiguredCloudTasksPublisher } from "../../shared/backend/queue/configured-cloud-tasks-publisher";
import type { QueuePublication } from "../../shared/backend/queue/queue-publisher";
import { collectCacheInvalidation } from "../../shared/cache-invalidation";
import { ContainerDotypos } from "../../shared/container-dotypos";
import {
  type RequestFollowUp,
  startRequestFollowUp,
} from "../../shared/request-follow-up";
import { requireProvenHost } from "../../shared/workspace-host";
import {
  makePassPurchaseOrderPaymentHandler,
  makeRequestPassPurchaseOrderPaymentHandler,
} from "../../workers/pass-purchase-order-payment-handler";
import { decideReleaseForCaller } from "../account/auth/caller-release";
import { CustomerAccountLinkRepository } from "../account/backend/customer-account-link.repository";
import { CustomerAccountSections } from "../account/backend/customer-account-sections";
import { CustomerDotyposAdapter } from "../account/backend/customer-dotypos-adapter.service";
import {
  paymentAnalytics,
  type RecordedPaymentAnalytics,
  sendPaymentAnalytics,
} from "../checkout/backend/analytics/captured-payment-analytics";
import {
  checkoutAccountAuthentication,
  checkoutDiscountService,
  checkoutReferralService,
} from "../checkout/checkout-discount-runtime";
import {
  type CheckoutPaymentSource,
  hostPaymentProvider,
  onPaymentHost,
} from "../checkout/checkout-payment-lookup";
import {
  websiteHostPaymentChannel,
  websitePaymentChannel,
} from "../checkout/checkout-payment-runtime";
import {
  isCheckoutRefusal,
  logCheckoutRefusal,
} from "../checkout/checkout-refusal";
import {
  decidePassCheckoutRelease,
  type PassCheckoutRelease,
} from "../checkout/checkout-release-decision";
import { suppliedPaymentDocuments } from "../legal/supplied-payment-documents";
import { ReferralRelease } from "../referrals/referral.service";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { WithdrawalRepository } from "../withdrawal/backend/withdrawal.repository";
import { CoworkPassesReleaseGate } from "./backend/cowork-passes-release-gate";
import {
  type EntryPackStatus,
  loadEntryPackStatus,
} from "./backend/entry-pack-status";
import {
  beginEntryPackCheckout,
  beginUnlimitedCheckout,
  payPassCheckout,
  repricePassCheckout,
} from "./backend/pass-checkout";
import { passCheckoutServices } from "./pass-checkout-services";
import { readPassPage } from "./pass-page-read";
import { readPassStatusRecordedRefund } from "./pass-status-withdrawal";

/**
 * What a read of the buyer's own orders runs with. It starts no purchase, and
 * it reads only the order's own documents.
 */
const orderReadRelease: PassCheckoutRelease = {
  coworkPasses: true,
  calendarSales: false,
  customerDiscounts: false,
  discountCodes: false,
  referrals: false,
  unlimitedAutoRenewal: false,
};

type CheckoutRequest = typeof PassCheckoutRequests.reprice.Type;

/**
 * What a checkout step leaves behind: payment analytics and queue messages
 * sent before the step answers, and the passes it found paid. The backend
 * delivers those itself. A website that still delivers the ones it is handed
 * repeats nothing, because runs for one order take turns.
 */
type PassPaymentEffects = {
  readonly analytics: RecordedPaymentAnalytics[];
  readonly publications: QueuePublication[];
  readonly fulfillments: OrderId[];
  /** Bounds the delivery of a paid pass by what the request has left. */
  readonly withinRequest: RequestFollowUp;
};

/** Made first in each step, since it starts the request's clock. */
const makeEffects = Effect.map(
  startRequestFollowUp,
  (withinRequest): PassPaymentEffects => ({
    analytics: [],
    publications: [],
    fulfillments: [],
    withinRequest,
  })
);

const accountDependencies = Layer.mergeAll(
  CustomerAccountSections.Default,
  CustomerDotyposAdapter.Default,
  ReviewAccounts.Default
).pipe(
  Layer.provideMerge(CustomerAccountLinkRepository.Default),
  Layer.provideMerge(checkoutAccountAuthentication),
  Layer.provideMerge(ContainerDotypos)
);

/**
 * What a pass checkout step runs with: the signed-in buyer, the pass and
 * reservation payment handlers, the providers, the release decisions and the
 * documents the website showed. Every host delivers a paid pass itself. An
 * ordinary host queues the delivery first and also names the pass in its
 * answer, for the website releases that deliver it too.
 */
const passCheckoutRuntime = (
  input: Pick<CheckoutRequest, "terms"> & {
    readonly release: PassCheckoutRelease;
    readonly provider: CheckoutPaymentSource;
  },
  effects: PassPaymentEffects
) => {
  const step = {
    analytics: paymentAnalytics(effects.analytics),
    publications: effects.publications,
  };
  const channel =
    input.provider === hostPaymentProvider
      ? websiteHostPaymentChannel(step)
      : websitePaymentChannel({ ...step, provider: input.provider });
  return passCheckoutServices({
    channel: {
      ...channel,
      passPurchase: ({ installed }) =>
        installed
          ? makePassPurchaseOrderPaymentHandler
          : makeRequestPassPurchaseOrderPaymentHandler({
              onPaid: (orderId) => {
                effects.fulfillments.push(orderId);
              },
              withinRequest: effects.withinRequest,
            }),
    },
    buyer: accountDependencies,
    offer: Layer.mergeAll(
      suppliedPaymentDocuments(input.terms, input.release.unlimitedAutoRenewal),
      CoworkPassesReleaseGate.fromDecision(input.release.coworkPasses),
      checkoutReferralService.pipe(
        Layer.provide(
          Layer.succeed(
            ReferralRelease,
            Effect.succeed(input.release.referrals)
          )
        )
      )
    ),
    pricing: checkoutDiscountService(input.release),
  });
};

/**
 * What a payment step hands back to the website. Its queue messages and
 * payment analytics are sent here once the step has finished, so none are
 * handed back. The paid passes stay listed until no supported website release
 * reads them.
 */
const websiteEffects = (effects: PassPaymentEffects) => ({
  analytics: [],
  fulfillments: effects.fulfillments,
});

/**
 * Publishes the queue messages a step collected once it has finished. A
 * queue outage must not make a paid pass look unpaid: once a pass is paid, a
 * message that cannot be published is logged and the step still answers.
 */
const publishStepMessages = (effects: PassPaymentEffects) => {
  const published = publishQueuePublications(effects.publications);
  return effects.fulfillments.length > 0 ? Effect.ignore(published) : published;
};

const orPassCheckoutRefused = answerFailure(
  () => new PassCheckoutRefused(),
  isCheckoutRefusal
);

const refused = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    // The answer never says why; the helper logs a refusal over a failure.
    Effect.tapError((error) =>
      isCheckoutRefusal(error) &&
      !(Predicate.hasProperty(error, "cause") && error.cause !== undefined)
        ? logCheckoutRefusal(error)
        : Effect.void
    ),
    orPassCheckoutRefused
  );

const orderId = (value: string) => orderIdSchema.make(value);
const promotionCode = (value: string | undefined) =>
  value === undefined
    ? undefined
    : Option.getOrUndefined(
        Schema.decodeUnknownOption(canonicalPromotionCodeSchema)(value)
      );

/** The buyer profile the website encoded, read in its phone region. */
const decodeBuyerProfile = (
  buyerProfile: (typeof PassCheckoutRequests.beginEntryPack.Type)["buyerProfile"]
) =>
  buyerProfile
    ? Effect.map(
        Schema.decodeUnknownEffect(
          customerProfileSchemas(buyerProfile.phoneRegion).save
        )(buyerProfile.profile),
        (profile) => ({ buyerProfile: profile })
      )
    : Effect.succeed({});

/** A paid pass in its wire form: the instant as text, a gift's details nested. */
const toWireStatus = (status: EntryPackStatus) => {
  if (status.status !== "paid") return status;
  const paid = {
    orderId: status.orderId,
    tier: status.tier,
    entryCount: status.entryCount,
    status: status.status,
    paidAt: status.paidAt.toString(),
    validFrom: status.validFrom,
    validUntil: status.validUntil,
  };
  if (!status.gift) {
    return status.autoRenewal
      ? { ...paid, autoRenewal: status.autoRenewal }
      : paid;
  }
  const { invitation, claimed, maskedHolderEmail } = status;
  return {
    ...paid,
    gift: {
      invitation,
      claimed,
      ...(maskedHolderEmail !== undefined && { maskedHolderEmail }),
    },
  };
};

/**
 * The pass checkout handlers. Queue messages a step collects are published
 * to Cloud Tasks once the step has finished, so none return to the website.
 */
export const PassesCheckoutRpcHandlers = PassesCheckoutRpcs.toLayer(
  PassesCheckoutRpcs.of({
    "PassesCheckout.beginEntryPack": Effect.fnUntraced(function* ({
      terms,
      rememberedReferralCode,
      buyerProfile,
      orderId: id,
      discountCodeOrderId,
      ...input
    }) {
      const effects = yield* makeEffects;
      const release = yield* decideReleaseForCaller(decidePassCheckoutRelease);
      const referralCode = promotionCode(rememberedReferralCode);
      return yield* refused(
        collectCacheInvalidation(
          Effect.gen(function* () {
            const checkout = yield* beginEntryPackCheckout({
              ...input,
              orderId: orderId(id),
              ...(discountCodeOrderId && {
                discountCodeOrderId: orderId(discountCodeOrderId),
              }),
              ...(yield* decodeBuyerProfile(buyerProfile)),
              ...(referralCode && { rememberedReferralCode: referralCode }),
            });
            return { checkout };
          }).pipe(
            Effect.provide(
              passCheckoutRuntime(
                { release, terms, provider: hostPaymentProvider },
                effects
              )
            ),
            Effect.tap(() => publishStepMessages(effects))
          )
        )
      );
    }),
    "PassesCheckout.beginUnlimited": Effect.fnUntraced(function* ({
      terms,
      rememberedReferralCode,
      buyerProfile,
      orderId: id,
      selection,
      renewsPassId,
      supersedeOrderId,
      supersedeOrderIds,
      discountCodeOrderId,
      legacyPredecessorOrderIds,
      ...input
    }) {
      const effects = yield* makeEffects;
      const release = yield* decideReleaseForCaller(decidePassCheckoutRelease);
      const referralCode = promotionCode(rememberedReferralCode);
      return yield* refused(
        collectCacheInvalidation(
          Effect.gen(function* () {
            const checkout = yield* beginUnlimitedCheckout({
              ...input,
              orderId: orderId(id),
              selection: {
                ...selection,
                startDate: plainDateStringSchema.make(selection.startDate),
              },
              ...(renewsPassId && { renewsPassId: orderId(renewsPassId) }),
              ...(supersedeOrderId && {
                supersedeOrderId: orderId(supersedeOrderId),
              }),
              ...(supersedeOrderIds && {
                supersedeOrderIds: supersedeOrderIds.map(orderId),
              }),
              ...(discountCodeOrderId && {
                discountCodeOrderId: orderId(discountCodeOrderId),
              }),
              ...(legacyPredecessorOrderIds && {
                legacyPredecessorOrderIds:
                  legacyPredecessorOrderIds.map(orderId),
              }),
              ...(yield* decodeBuyerProfile(buyerProfile)),
              ...(referralCode && { rememberedReferralCode: referralCode }),
            });
            return { checkout };
          }).pipe(
            Effect.provide(
              passCheckoutRuntime(
                { release, terms, provider: hostPaymentProvider },
                effects
              )
            ),
            Effect.tap(() => publishStepMessages(effects))
          )
        )
      );
    }),
    "PassesCheckout.reprice": Effect.fnUntraced(function* ({
      terms,
      rememberedReferralCode,
      orderId: id,
      ...input
    }) {
      const effects = yield* makeEffects;
      const release = yield* decideReleaseForCaller(decidePassCheckoutRelease);
      const referralCode = promotionCode(rememberedReferralCode);
      return yield* refused(
        collectCacheInvalidation(
          Effect.map(
            repricePassCheckout({
              ...input,
              orderId: orderId(id),
              ...(referralCode && { rememberedReferralCode: referralCode }),
            }),
            (checkout) => ({ checkout })
          ).pipe(
            Effect.provide(
              passCheckoutRuntime(
                { release, terms, provider: hostPaymentProvider },
                effects
              )
            ),
            Effect.tap(() => publishStepMessages(effects))
          )
        )
      );
    }),
    "PassesCheckout.pay": Effect.fnUntraced(function* ({
      terms,
      provider,
      orderId: id,
      priorPaymentAttemptId,
      submittedCode,
      billing,
      renewalAuthorization,
      ...input
    }) {
      const effects = yield* makeEffects;
      const release = yield* decideReleaseForCaller(decidePassCheckoutRelease);
      const code = promotionCode(submittedCode);
      return yield* refused(
        collectCacheInvalidation(
          Effect.gen(function* () {
            const checkout = yield* payPassCheckout({
              ...input,
              orderId: orderId(id),
              ...(priorPaymentAttemptId && {
                priorPaymentAttemptId: paymentAttemptIdSchema.make(
                  priorPaymentAttemptId
                ),
              }),
              ...(code && { submittedCode: code }),
              ...(billing && {
                billing: yield* Schema.decodeUnknownEffect(
                  reservationBillingSelectionSchema
                )(billing),
              }),
              ...(renewalAuthorization && {
                renewalAuthorization: {
                  amount: yield* Schema.decodeUnknownEffect(positiveMoneyCodec)(
                    renewalAuthorization.amount
                  ),
                  nextRenewalOn: plainDateStringSchema.make(
                    renewalAuthorization.nextRenewalOn
                  ),
                  termsHash: renewalAuthorization.termsHash,
                },
              }),
            });
            return { checkout, ...websiteEffects(effects) };
          }).pipe(
            Effect.provide(
              passCheckoutRuntime({ release, terms, provider }, effects)
            ),
            Effect.tap(() => publishStepMessages(effects))
          )
        )
      ).pipe(sendPaymentAnalytics(effects.analytics));
    }),
    "PassesCheckout.readPage": Effect.fnUntraced(function* (request) {
      const effects = yield* makeEffects;
      return yield* refused(
        // The host is proven; an installation must also bind its test payments.
        onPaymentHost(
          Effect.fnUntraced(function* () {
            // Only a continued Unlimited purchase discloses a renewal, which
            // needs its release and the documents the website shows.
            const offer =
              request.kind === "unlimited-continuation"
                ? {
                    release: yield* decideReleaseForCaller(
                      decidePassCheckoutRelease
                    ),
                    terms: request.terms,
                  }
                : { release: orderReadRelease, terms: [] };
            return yield* collectCacheInvalidation(
              readPassPage(request).pipe(
                Effect.provide(
                  passCheckoutRuntime(
                    {
                      ...offer,
                      provider:
                        (request.kind === "entry-pack"
                          ? request.provider
                          : undefined) ?? hostPaymentProvider,
                    },
                    effects
                  )
                ),
                Effect.tap(() => publishStepMessages(effects))
              )
            );
          })
        )
      ).pipe(sendPaymentAnalytics(effects.analytics));
    }),
    "PassesCheckout.refreshPurchaseStatus": Effect.fnUntraced(function* ({
      orderId: id,
      viewer,
      provider,
      includeRecordedWithdrawal,
    }) {
      const effects = yield* makeEffects;
      return yield* refused(
        collectCacheInvalidation(
          Effect.gen(function* () {
            const status = yield* loadEntryPackStatus(orderId(id), viewer);
            const recordedRefund = yield* readPassStatusRecordedRefund({
              status,
              viewer,
              includeRecordedWithdrawal,
            });
            return {
              status: toWireStatus(status),
              ...(recordedRefund !== undefined && { recordedRefund }),
              ...websiteEffects(effects),
            };
          }).pipe(
            Effect.provide(
              Layer.merge(
                passCheckoutRuntime(
                  {
                    provider,
                    release: orderReadRelease,
                    terms: [],
                  },
                  effects
                ),
                WithdrawalRepository.Default
              )
            ),
            Effect.tap(() => publishStepMessages(effects))
          )
        )
      ).pipe(sendPaymentAnalytics(effects.analytics));
    }),
  })
).pipe(
  Layer.provide(ConfiguredCloudTasksPublisher),
  Layer.merge(Layer.effect(RequirePassPageHost, requireProvenHost(refused)))
);
