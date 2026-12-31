import "server-only";

import {
  type BeginEntryPackCheckoutInput,
  type BeginUnlimitedCheckoutInput,
  beginEntryPackCheckout,
  beginUnlimitedCheckout,
  type PayPassCheckoutInput,
  payPassCheckout,
  type RepricePassCheckoutInput,
  repricePassCheckout,
} from "@deskohub/workspace-backend/features/passes/backend/pass-checkout";
import { GoogleCalendarWorkspaceLimitationsService } from "@deskohub/workspace-backend/features/reservation/backend/google-calendar-workspace-limitations.service";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { customerProfileSchemas } from "@deskohub/workspace-customer-api";
import { reservationBillingSelectionSchema } from "@deskohub/workspace-domain/features/accounting/reservation-billing-selection.i18n";
import { isPassWithdrawalStatus } from "@deskohub/workspace-domain/features/passes/pass-checkout";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import type { PassCheckoutResults } from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Schema } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import { CustomerAccountContactService } from "@/features/account/backend/customer-account-contact.service";
import { CustomerAccountSections } from "@/features/account/backend/customer-account-sections";
import { AccountingDocumentSnapshots } from "@/features/accounting/backend/accounting-document-snapshots";
import { AccountingSnapshotKeyService } from "@/features/accounting/backend/accounting-snapshot-key.service";
import { capturePaymentAnalytics } from "@/features/checkout/backend/analytics/captured-payment-analytics.server";
import { CheckoutAnalytics } from "@/features/checkout/backend/analytics/checkout-analytics.service";
import { checkoutSubmitDeadline } from "@/features/checkout/backend/checkout/checkout-submit-deadline";
import { LatePaymentVerificationService } from "@/features/checkout/backend/payment/late-payment-verification.service";
import {
  fulfillPassPurchases,
  liveOrderPaymentHandlers,
} from "@/features/checkout/backend/payment/order-payment-handlers.service";
import { checkoutPaymentProviderMode } from "@/features/checkout/backend/payment/payment-provider-selection";
import { PaymentProvidersLive } from "@/features/checkout/backend/payment/payment-providers";
import { LegalEvidenceEventRepository } from "@/features/checkout/backend/repositories/legal-evidence-event.repository";
import { canonicalPromotionCodeSchema } from "@/features/discounts/contracts";
import { DiscountService } from "@/features/discounts/discount.service";
import { defaultPhoneRegion } from "@/features/i18n";
import { listPublishedPaymentDocuments } from "@/features/legal/published-payment-documents.server";
import { type OrderId, orderIdSchema } from "@/features/order";
import { ReferralService } from "@/features/referrals";
import { ReferralReleaseGateRequest } from "@/features/referrals/referral-release-gate.server";
import { RememberedReferral } from "@/features/referrals/remembered-referral.service";
import {
  revalidateInvalidatedTagsAfterResponse,
  updateInvalidatedTags,
} from "@/shared/backend/cache-invalidation";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { VercelQueuePublisher } from "@/shared/backend/queue/vercel-queue-publisher";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import { passesBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import {
  CoworkUnlimitedAutoRenewalReleaseGate,
  CoworkUnlimitedAutoRenewalReleaseGateForRun,
} from "./cowork-unlimited-auto-renewal-release-gate";
import { PassCheckoutLocalLive } from "./pass-checkout-runtime.server";

/**
 * Pass checkout through `WORKSPACE_PASSES_TRANSPORT`: on this deployment
 * with its own services, or through `PassesCheckout` on the Workspace
 * backend. Each step answers the same result either way. After a backend
 * call, this deployment invalidates caches, captures payment analytics
 * and delivers paid passes.
 */

type BeginEntryPackResult = typeof PassCheckoutResults.beginEntryPack.Type;
type BeginUnlimitedResult = typeof PassCheckoutResults.beginUnlimited.Type;
type RepriceResult = typeof PassCheckoutResults.reprice.Type;
type PayResult = typeof PassCheckoutResults.pay.Type;

const purchaseLayer = Layer.mergeAll(
  WorkspaceDatabase.Default,
  CurrentCustomerAccount.Live,
  CustomerAccountContactService.Live,
  CustomerAccountSections.Live,
  DiscountService.Live,
  PassCheckoutLocalLive
).pipe(Layer.provide(ReferralReleaseGateRequest));

/** What Unlimited checkout runs with on this deployment. */
export const unlimitedPurchaseLayer = Layer.mergeAll(
  purchaseLayer,
  WorkspaceDotyposLayer,
  WorkspaceDatabaseAdvisoryLock.Default,
  GoogleCalendarWorkspaceLimitationsService.Live,
  WorkspaceReservationRepository.Default.pipe(
    Layer.provide(WorkspaceDatabase.Default)
  )
);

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
).pipe(Layer.provide(VercelQueuePublisher));

/** The referral the buyer's browser remembers, as a canonical code. */
const rememberedReferralCode = Effect.gen(function* () {
  const remembered = yield* RememberedReferral;
  return Option.getOrUndefined(
    Schema.decodeUnknownOption(canonicalPromotionCodeSchema)(
      yield* remembered.code
    )
  );
}).pipe(
  Effect.provide(
    RememberedReferral.Cookies.pipe(
      Layer.provide(
        Layer.mergeAll(ReferralService.Live, CurrentCustomerAccount.Live)
      ),
      Layer.provide(ReferralReleaseGateRequest)
    )
  )
);

/** The remembered referral as the browser holds it, for the backend to check. */
const browserReferralCode = Effect.map(RememberedReferral.browserCode, (code) =>
  Option.getOrUndefined(
    Schema.decodeUnknownOption(canonicalPromotionCodeSchema)(code)
  )
).pipe(Effect.provide(ReferralReleaseGateRequest));

/**
 * The documents every backend step reads: the ones this website shows, which
 * the buyer accepts. The backend decides what it may offer under them.
 */
const shownDocuments = CoworkUnlimitedAutoRenewalReleaseGate.isOpen.pipe(
  Effect.provide(CoworkUnlimitedAutoRenewalReleaseGateForRun),
  Effect.map((unlimitedAutoRenewalEnabled) => ({
    terms: listPublishedPaymentDocuments(unlimitedAutoRenewalEnabled).map(
      ({ locale, termsAndConditions, operatingRules }) => ({
        locale,
        termsAndConditions,
        operatingRules,
      })
    ),
  }))
);

const customerCaller = (locale: BeginEntryPackCheckoutInput["locale"]) =>
  Effect.map(currentRequestHeaders, (headers) =>
    RequestCaller.customer(headers, locale)
  );

/**
 * A buyer the backend refuses to recognise answers as signed out, as an
 * inactive session does on this deployment. A review account, which the
 * backend forbids, answers as this deployment's purchase refuses it: with no
 * Dotypos customer it cannot start a purchase, so it owns no order to
 * reprice or pay.
 */
const refusedCaller =
  (forbidden: "buyer-profile-required" | "unavailable") =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) => {
    const signedOut = () => Effect.succeed({ status: "signed_out" as const });
    return effect.pipe(
      Effect.catchTags({
        CallerUnauthenticated: signedOut,
        CallerDeletionPending: signedOut,
        CallerEmailUnverified: signedOut,
        CallerForbidden: () =>
          Effect.succeed({
            status: "purchase_error" as const,
            reason: forbidden,
          }),
      })
    );
  };

/** Capture analytics and deliver settled passes on this deployment. */
const deliverPaymentEffects = Effect.fnUntraced(function* (effects: {
  readonly analytics: Parameters<typeof capturePaymentAnalytics>[0];
  readonly fulfillments: readonly string[];
}) {
  // Capture is best effort. Let it finish even if delivery fails.
  const [, delivered] = yield* Effect.all(
    [
      capturePaymentAnalytics(effects.analytics),
      Effect.result(
        fulfillPassPurchases(
          effects.fulfillments.map((id) => orderIdSchema.make(id))
        )
      ),
    ],
    { concurrency: "unbounded" }
  );
  return yield* Effect.fromResult(delivered);
});

const encodeBuyerProfile = (
  locale: BeginEntryPackCheckoutInput["locale"],
  buyerProfile: BeginEntryPackCheckoutInput["buyerProfile"]
) => {
  if (!buyerProfile) return Effect.succeed({});
  const phoneRegion = defaultPhoneRegion(locale);
  return Schema.encodeEffect(customerProfileSchemas(phoneRegion).save)(
    buyerProfile
  ).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.JsonObject)),
    Effect.map((profile) => ({ buyerProfile: { phoneRegion, profile } }))
  );
};

export const beginEntryPackCheckoutWithTransport = Effect.fnUntraced(function* (
  input: Omit<BeginEntryPackCheckoutInput, "rememberedReferralCode">
) {
  const { transport, preview } = yield* passesBackend;
  if (transport === "local") {
    const referralCode = yield* rememberedReferralCode;
    const local: BeginEntryPackResult = yield* beginEntryPackCheckout({
      ...input,
      ...(referralCode && { rememberedReferralCode: referralCode }),
    }).pipe(Effect.provide(purchaseLayer));
    return local;
  }
  const referralCode = yield* browserReferralCode;
  const documents = yield* shownDocuments;
  const { buyerProfile, ...details } = input;
  const profile = yield* encodeBuyerProfile(input.locale, buyerProfile);
  const result: BeginEntryPackResult = yield* withWorkspaceRpcClient(
    yield* customerCaller(input.locale),
    preview,
    (client) =>
      client.beginEntryPackCheckout({
        ...details,
        ...documents,
        ...profile,
        ...(referralCode && { rememberedReferralCode: referralCode }),
      }),
    "protected-reservation",
    checkoutSubmitDeadline
  ).pipe(
    Effect.flatMap(updateInvalidatedTags),
    Effect.map(({ checkout }) => checkout),
    refusedCaller("buyer-profile-required")
  );
  return result;
});

export const beginUnlimitedCheckoutWithTransport = Effect.fnUntraced(function* (
  input: Omit<BeginUnlimitedCheckoutInput, "rememberedReferralCode">
) {
  const { transport, preview } = yield* passesBackend;
  if (transport === "local") {
    const referralCode = yield* rememberedReferralCode;
    const local: BeginUnlimitedResult = yield* beginUnlimitedCheckout({
      ...input,
      ...(referralCode && { rememberedReferralCode: referralCode }),
    }).pipe(Effect.provide(unlimitedPurchaseLayer));
    return local;
  }
  const referralCode = yield* browserReferralCode;
  const documents = yield* shownDocuments;
  const { buyerProfile, ...details } = input;
  const profile = yield* encodeBuyerProfile(input.locale, buyerProfile);
  const result: BeginUnlimitedResult = yield* withWorkspaceRpcClient(
    yield* customerCaller(input.locale),
    preview,
    (client) =>
      client.beginUnlimitedCheckout({
        ...details,
        ...documents,
        ...profile,
        ...(referralCode && { rememberedReferralCode: referralCode }),
      }),
    "protected-reservation",
    checkoutSubmitDeadline
  ).pipe(
    Effect.flatMap(updateInvalidatedTags),
    Effect.map(({ checkout }) => checkout),
    refusedCaller("buyer-profile-required")
  );
  return result;
});

export const repricePassCheckoutWithTransport = Effect.fnUntraced(function* (
  input: Omit<RepricePassCheckoutInput, "rememberedReferralCode"> & {
    readonly locale: BeginEntryPackCheckoutInput["locale"];
  }
) {
  const { transport, preview } = yield* passesBackend;
  const { locale, ...details } = input;
  if (transport === "local") {
    const referralCode = yield* rememberedReferralCode;
    const local: RepriceResult = yield* repricePassCheckout({
      ...details,
      ...(referralCode && { rememberedReferralCode: referralCode }),
    }).pipe(Effect.provide(purchaseLayer));
    return local;
  }
  const referralCode = yield* browserReferralCode;
  const documents = yield* shownDocuments;
  const result: RepriceResult = yield* withWorkspaceRpcClient(
    yield* customerCaller(locale),
    preview,
    (client) =>
      client.repricePassCheckout({
        ...details,
        ...documents,
        ...(referralCode && { rememberedReferralCode: referralCode }),
      }),
    "protected-reservation",
    checkoutSubmitDeadline
  ).pipe(
    Effect.flatMap(updateInvalidatedTags),
    Effect.map(({ checkout }) => checkout),
    refusedCaller("unavailable")
  );
  return result;
});

export const payPassCheckoutWithTransport = Effect.fnUntraced(function* (
  input: PayPassCheckoutInput & {
    readonly locale: BeginEntryPackCheckoutInput["locale"];
  }
) {
  const { transport, preview } = yield* passesBackend;
  if (transport === "local") {
    const local: PayResult = yield* payPassCheckout(input).pipe(
      Effect.provide(payLayer)
    );
    return local;
  }
  const documents = yield* shownDocuments;
  const {
    locale,
    billing,
    renewalAuthorization,
    returnTarget: _,
    ...details
  } = input;
  const encodedBilling = billing
    ? yield* Schema.encodeEffect(reservationBillingSelectionSchema)(
        billing
      ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.JsonObject)))
    : undefined;
  const provider = yield* checkoutPaymentProviderMode;
  const result: PayResult = yield* withWorkspaceRpcClient(
    yield* customerCaller(locale),
    preview,
    (client) =>
      client.payPassCheckout({
        ...details,
        ...documents,
        provider,
        ...(encodedBilling && { billing: encodedBilling }),
        ...(renewalAuthorization && { renewalAuthorization }),
      }),
    "protected-reservation",
    checkoutSubmitDeadline
  ).pipe(
    Effect.flatMap(updateInvalidatedTags),
    Effect.tap(deliverPaymentEffects),
    Effect.map(({ checkout }) => checkout),
    refusedCaller("unavailable")
  );
  return result;
});

export type PassPurchaseStatusViewer = "buyer" | "site";

type WirePassPurchaseStatus = typeof PassCheckoutResults.purchaseStatus.Type;

export type RemotePassPurchaseStatus = WirePassPurchaseStatus & {
  readonly recordedRefund?: Money;
};

const withRecordedRefund = (
  reply: {
    readonly status: WirePassPurchaseStatus;
    readonly recordedRefund?: Money;
  },
  includeRecordedWithdrawal: boolean
): RemotePassPurchaseStatus =>
  includeRecordedWithdrawal &&
  reply.recordedRefund !== undefined &&
  isPassWithdrawalStatus(reply.status)
    ? {
        ...reply.status,
        recordedRefund: {
          value: reply.recordedRefund.value,
          exponent: reply.recordedRefund.exponent,
          currency: reply.recordedRefund.currency,
        },
      }
    : reply.status;

/**
 * The pass purchase status through `PassesCheckout.refreshPurchaseStatus`.
 * Refreshing it can settle a payment, which the backend leaves here to
 * deliver. Each read's stale tags are refreshed after the response, even when
 * a later step fails.
 */
export const loadPassPurchaseStatusRemotely = Effect.fnUntraced(function* (
  orderId: OrderId,
  viewer: PassPurchaseStatusViewer,
  locale: BeginEntryPackCheckoutInput["locale"],
  preview: Effect.Success<typeof passesBackend>["preview"]
) {
  const headers = yield* currentRequestHeaders;
  const provider = yield* checkoutPaymentProviderMode;
  const includeRecordedWithdrawal =
    viewer === "site" && preview?.installed === true;
  const refresh = withWorkspaceRpcClient(
    RequestCaller.customer(headers, locale),
    preview,
    (client) =>
      client.refreshPassPurchaseStatus({
        orderId,
        viewer,
        provider,
        ...(includeRecordedWithdrawal && { includeRecordedWithdrawal: true }),
      }),
    "protected-reservation"
  ).pipe(revalidateInvalidatedTagsAfterResponse);
  const first = yield* refresh;
  yield* deliverPaymentEffects(first);
  if (first.fulfillments.length === 0) {
    return withRecordedRefund(first, includeRecordedWithdrawal);
  }
  // The refresh settled a payment that this deployment just delivered, so
  // the status page reads the delivered purchase.
  const delivered = yield* refresh;
  yield* deliverPaymentEffects(delivered);
  return withRecordedRefund(delivered, includeRecordedWithdrawal);
});
