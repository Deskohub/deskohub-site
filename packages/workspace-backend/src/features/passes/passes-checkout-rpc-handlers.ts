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
  type PaymentAnalytics,
} from "@deskohub/workspace-rpc";
import { Duration, Effect, Layer, Option, Predicate, Schema } from "effect";
import { answerFailure } from "../../shared/answer-unavailable";
import {
  collectQueuePublications,
  publishQueuePublications,
} from "../../shared/backend/queue/collected-queue-publisher";
import { ConfiguredCloudTasksPublisher } from "../../shared/backend/queue/configured-cloud-tasks-publisher";
import type { QueuePublication } from "../../shared/backend/queue/queue-publisher";
import { collectCacheInvalidation } from "../../shared/cache-invalidation";
import {
  ContainerCalendarResources,
  ContainerGoogleCalendar,
} from "../../shared/container-calendar";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import { decideReleaseForCaller } from "../account/auth/caller-release";
import { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import { CustomerAccountContactService } from "../account/backend/customer-account-contact.service";
import { CustomerAccountLinkRepository } from "../account/backend/customer-account-link.repository";
import { CustomerAccountSections } from "../account/backend/customer-account-sections";
import { CustomerDotyposAdapter } from "../account/backend/customer-dotypos-adapter.service";
import { CustomerProfileService } from "../account/backend/customer-profile.service";
import { AccountingDocumentSnapshots } from "../accounting/accounting-document-snapshots";
import { AccountingSnapshotKeyService } from "../accounting/accounting-snapshot-key.service";
import { CheckoutAnalytics } from "../checkout/backend/analytics/checkout-analytics.service";
import { PayableCheckout } from "../checkout/backend/checkout/payable-checkout.service";
import { PaymentPageProviderStatus } from "../checkout/backend/checkout/payment-page-provider-status";
import { PaymentReturnDestination } from "../checkout/backend/checkout/payment-return-destination";
import { LatePaymentVerificationService } from "../checkout/backend/payment/late-payment-verification.service";
import { PaymentSessions } from "../checkout/backend/payment/payment-session";
import { ProviderPaymentFinalizationService } from "../checkout/backend/payment/provider-payment-finalization.service";
import { LatePaymentRecoveryRepository } from "../checkout/backend/repositories/late-payment-recovery.repository";
import { LegalEvidenceEventRepository } from "../checkout/backend/repositories/legal-evidence-event.repository";
import { PaymentAttemptRepository } from "../checkout/backend/repositories/payment-attempt.repository";
import { PaymentLifecycleRepository } from "../checkout/backend/repositories/payment-lifecycle.repository";
import {
  checkoutAccountAuthentication,
  checkoutDiscountService,
  checkoutReferralService,
} from "../checkout/checkout-discount-runtime";
import {
  getCheckoutUrls,
  getProviderRuntime,
  orderHandlers,
  queueServices,
} from "../checkout/checkout-payment-runtime";
import {
  isCheckoutRefusal,
  logCheckoutRefusal,
} from "../checkout/checkout-refusal";
import {
  decidePassCheckoutRelease,
  type PassCheckoutRelease,
} from "../checkout/checkout-release-decision";
import { paymentAnalytics } from "../checkout/reservation-payment-rpc";
import { suppliedPaymentDocuments } from "../legal/supplied-payment-documents";
import { ReferralRelease } from "../referrals/referral.service";
import { GoogleCalendarWorkspaceLimitationsService } from "../reservation/backend/google-calendar-workspace-limitations.service";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { CoworkPassesReleaseGate } from "./backend/cowork-passes-release-gate";
import { makeEntryPackOrderPaymentHandler } from "./backend/entry-pack-order-payment-handler";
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

type CheckoutRequest = typeof PassCheckoutRequests.reprice.Type;

/**
 * What a checkout step leaves behind: analytics and fulfillments for the
 * website to deliver, and queue messages published after the step.
 */
type PassPaymentEffects = {
  readonly analytics: (typeof PaymentAnalytics.Type)[];
  readonly publications: QueuePublication[];
  readonly fulfillments: OrderId[];
};

const makeEffects = (): PassPaymentEffects => ({
  analytics: [],
  publications: [],
  fulfillments: [],
});

const accountDependencies = Layer.mergeAll(
  CustomerAccountSections.Default,
  CustomerDotyposAdapter.Default,
  ReviewAccounts.Default
).pipe(
  Layer.provideMerge(CustomerAccountLinkRepository.Default),
  Layer.provideMerge(checkoutAccountAuthentication),
  Layer.provideMerge(ContainerDotypos)
);

const calendarLimitations =
  GoogleCalendarWorkspaceLimitationsService.Default.pipe(
    Layer.provide(
      Layer.merge(ContainerCalendarResources, ContainerGoogleCalendar)
    )
  );

/**
 * What a pass checkout step runs with: the signed-in buyer, the pass and
 * reservation payment handlers, the providers, the release decisions and the
 * documents the website showed. Paid passes come back as fulfillments for the
 * website to deliver, since their receipts and invoices render there.
 */
const passCheckoutRuntime = (
  input: Pick<CheckoutRequest, "terms"> & {
    readonly release: PassCheckoutRelease;
    readonly provider: Parameters<typeof getProviderRuntime>[0];
  },
  effects: PassPaymentEffects
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const { providers, timeout } = yield* getProviderRuntime(input.provider);
      const { paymentSession, urls } = yield* getCheckoutUrls;
      const publisher = collectQueuePublications(effects.publications);
      const passPurchase = makeEntryPackOrderPaymentHandler((orderId) =>
        Effect.sync(() => {
          effects.fulfillments.push(orderId);
        })
      );
      const base = Layer.mergeAll(
        WorkspaceReservationRepository.Default,
        PaymentAttemptRepository.Default,
        SealedStateKeys.Default,
        calendarLimitations,
        suppliedPaymentDocuments(
          input.terms,
          input.release.unlimitedAutoRenewal
        ),
        Layer.succeed(CheckoutAnalytics, paymentAnalytics(effects.analytics)),
        Layer.succeed(PaymentSessions, { start: paymentSession }),
        Layer.succeed(PaymentReturnDestination, {
          passPurchase: ({ target, orderId }) =>
            Effect.succeed(urls.passPurchaseReturnDestination(target, orderId)),
        }),
        CoworkPassesReleaseGate.fromDecision(input.release.coworkPasses),
        checkoutReferralService.pipe(
          Layer.provide(
            Layer.succeed(
              ReferralRelease,
              Effect.succeed(input.release.referrals)
            )
          )
        )
      ).pipe(
        Layer.provideMerge(
          AccountingDocumentSnapshots.Default.pipe(
            Layer.provide(AccountingSnapshotKeyService.Default)
          )
        ),
        Layer.provideMerge(providers),
        Layer.provideMerge(accountDependencies)
      );
      const records = Layer.mergeAll(
        PaymentLifecycleRepository.Default,
        LatePaymentRecoveryRepository.Default,
        PayableCheckout.Default,
        LegalEvidenceEventRepository.Default,
        checkoutDiscountService(input.release)
      ).pipe(Layer.provideMerge(base));
      const account = Layer.mergeAll(
        CurrentCustomerAccount.Default,
        CustomerProfileService.Default
      ).pipe(Layer.provideMerge(records));
      const payments = orderHandlers(publisher, { passPurchase }).pipe(
        Layer.provide(queueServices(publisher)),
        Layer.provideMerge(
          PaymentPageProviderStatus.withVerificationTimeout(
            Duration.millis(timeout)
          )
        ),
        Layer.provideMerge(account)
      );
      return Layer.mergeAll(
        LatePaymentVerificationService.Default,
        ProviderPaymentFinalizationService.Default,
        CustomerAccountContactService.Default
      ).pipe(Layer.provideMerge(payments));
    })
  );

/**
 * What the website delivers after a payment step. Its queue messages are
 * published here once the step has finished, so none are handed back.
 */
const websiteEffects = (effects: PassPaymentEffects) => ({
  analytics: effects.analytics,
  fulfillments: effects.fulfillments,
});

/**
 * Publishes the queue messages a step collected once it has finished. A
 * queue outage must not hold back a paid pass's delivery: with passes to
 * deliver, a message that cannot be published is logged and the step still
 * answers with them.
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

const checkoutProvider = "nexi" as const;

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
      release: _answer,
      terms,
      rememberedReferralCode,
      buyerProfile,
      orderId: id,
      discountCodeOrderId,
      ...input
    }) {
      const release = yield* decideReleaseForCaller(decidePassCheckoutRelease);
      const effects = makeEffects();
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
                { release, terms, provider: checkoutProvider },
                effects
              )
            ),
            Effect.tap(() => publishStepMessages(effects))
          )
        )
      );
    }),
    "PassesCheckout.beginUnlimited": Effect.fnUntraced(function* ({
      release: _answer,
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
      const release = yield* decideReleaseForCaller(decidePassCheckoutRelease);
      const effects = makeEffects();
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
                { release, terms, provider: checkoutProvider },
                effects
              )
            ),
            Effect.tap(() => publishStepMessages(effects))
          )
        )
      );
    }),
    "PassesCheckout.reprice": Effect.fnUntraced(function* ({
      release: _answer,
      terms,
      rememberedReferralCode,
      orderId: id,
      ...input
    }) {
      const release = yield* decideReleaseForCaller(decidePassCheckoutRelease);
      const effects = makeEffects();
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
                { release, terms, provider: checkoutProvider },
                effects
              )
            ),
            Effect.tap(() => publishStepMessages(effects))
          )
        )
      );
    }),
    "PassesCheckout.pay": Effect.fnUntraced(function* ({
      release: _answer,
      terms,
      provider,
      orderId: id,
      priorPaymentAttemptId,
      submittedCode,
      billing,
      renewalAuthorization,
      ...input
    }) {
      const release = yield* decideReleaseForCaller(decidePassCheckoutRelease);
      const effects = makeEffects();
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
      );
    }),
    "PassesCheckout.refreshPurchaseStatus": Effect.fnUntraced(function* ({
      orderId: id,
      viewer,
      provider,
    }) {
      const effects = makeEffects();
      return yield* refused(
        collectCacheInvalidation(
          Effect.gen(function* () {
            const status = yield* loadEntryPackStatus(orderId(id), viewer);
            return {
              status: toWireStatus(status),
              ...websiteEffects(effects),
            };
          }).pipe(
            Effect.provide(
              passCheckoutRuntime(
                {
                  provider,
                  // A status read starts no purchase, and it reads only the
                  // order's own documents.
                  release: {
                    coworkPasses: true,
                    calendarSales: false,
                    customerDiscounts: false,
                    discountCodes: false,
                    referrals: false,
                    unlimitedAutoRenewal: false,
                  },
                  terms: [],
                },
                effects
              )
            ),
            Effect.tap(() => publishStepMessages(effects))
          )
        )
      );
    }),
  })
).pipe(Layer.provide(ConfiguredCloudTasksPublisher));
