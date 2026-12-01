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
import type { PassCheckoutResults } from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Result, Schema } from "effect";
import { updateTag } from "next/cache";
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
import { paymentRelease } from "@/features/checkout/backend/checkout/reservation-payment-transport.server";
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
import { type OrderId, orderIdSchema } from "@/features/order";
import { ReferralService } from "@/features/referrals";
import { ReferralReleaseGateRequest } from "@/features/referrals/referral-release-gate.server";
import { RememberedReferral } from "@/features/referrals/remembered-referral.service";
import { reservationBillingSelectionSchema } from "@/features/reservation/reservation-billing";
import { GoogleCalendarWorkspaceLimitationsLive } from "@/features/reservation/backend/google-calendar-workspace-limitations.service";
import { WorkspaceReservationRepository } from "@/features/reservation/backend/workspace-reservation.repository";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { replayQueuePublications } from "@/shared/backend/queue/replay-queue-publications";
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
import { passCheckoutTerms } from "./pass-payment-terms.server";

/**
 * Pass checkout through `WORKSPACE_PASSES_TRANSPORT`: on this deployment
 * with its own services, or through `PassesCheckout` on the Workspace
 * backend. Each step answers the same result either way. A backend call
 * leaves its cache invalidations, queue messages, payment analytics and paid
 * pass deliveries here, and this deployment replays them.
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

/** The release gates and documents every backend step reads. */
const remoteContext = Effect.all({
  release: paymentRelease,
  unlimitedAutoRenewalEnabled:
    CoworkUnlimitedAutoRenewalReleaseGate.isOpen.pipe(
      Effect.provide(CoworkUnlimitedAutoRenewalReleaseGateForRun)
    ),
}).pipe(
  Effect.map(({ release, unlimitedAutoRenewalEnabled }) => ({
    release: {
      coworkPasses: release.coworkPasses,
      calendarSales: release.calendarSales,
      customerDiscounts: release.customerDiscounts,
      discountCodes: release.discountCodes,
      referrals: release.referrals,
    },
    terms: passCheckoutTerms(unlimitedAutoRenewalEnabled),
  })),
  Effect.provide(ReferralReleaseGateRequest)
);

const customerCaller = (locale: BeginEntryPackCheckoutInput["locale"]) =>
  Effect.map(currentRequestHeaders, (headers) =>
    RequestCaller.customer(headers, locale)
  );

/** A Server Action updates the tags a backend step invalidated in place. */
const updateInvalidated = <A>({
  result,
  invalidated,
}: {
  readonly result: A;
  readonly invalidated: readonly string[];
}) => {
  for (const tag of invalidated) updateTag(tag);
  return result;
};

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

/** Replays what a backend payment step left for this deployment. */
const replayPaymentEffects = Effect.fnUntraced(function* (effects: {
  readonly analytics: Parameters<typeof capturePaymentAnalytics>[0];
  readonly publications: Parameters<typeof replayQueuePublications>[0];
  readonly fulfillments: readonly string[];
}) {
  // Each runs even when another fails: a queue outage must not hold back a
  // paid pass's delivery, and the caller still sees the first failure.
  const outcomes = yield* Effect.all(
    [
      replayQueuePublications(effects.publications),
      capturePaymentAnalytics(effects.analytics),
      fulfillPassPurchases(
        effects.fulfillments.map((id) => orderIdSchema.make(id))
      ).pipe(Effect.provide(VercelQueuePublisher)),
    ],
    { concurrency: "unbounded", mode: "result" }
  );
  const [queued, captured, delivered] = outcomes;
  if (Result.isFailure(queued)) return yield* Effect.fail(queued.failure);
  if (Result.isFailure(captured)) return yield* Effect.fail(captured.failure);
  if (Result.isFailure(delivered)) return yield* Effect.fail(delivered.failure);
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
  const context = yield* remoteContext;
  const { buyerProfile, ...details } = input;
  const profile = yield* encodeBuyerProfile(input.locale, buyerProfile);
  const result: BeginEntryPackResult = yield* withWorkspaceRpcClient(
    yield* customerCaller(input.locale),
    preview,
    (client) =>
      client.beginEntryPackCheckout({
        ...details,
        ...context,
        ...profile,
        ...(referralCode && { rememberedReferralCode: referralCode }),
      }),
    "protected-reservation",
    checkoutSubmitDeadline
  ).pipe(
    Effect.map((response) => updateInvalidated(response).checkout),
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
  const context = yield* remoteContext;
  const { buyerProfile, ...details } = input;
  const profile = yield* encodeBuyerProfile(input.locale, buyerProfile);
  const result: BeginUnlimitedResult = yield* withWorkspaceRpcClient(
    yield* customerCaller(input.locale),
    preview,
    (client) =>
      client.beginUnlimitedCheckout({
        ...details,
        ...context,
        ...profile,
        ...(referralCode && { rememberedReferralCode: referralCode }),
      }),
    "protected-reservation",
    checkoutSubmitDeadline
  ).pipe(
    Effect.map((response) => updateInvalidated(response).checkout),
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
  const context = yield* remoteContext;
  const result: RepriceResult = yield* withWorkspaceRpcClient(
    yield* customerCaller(locale),
    preview,
    (client) =>
      client.repricePassCheckout({
        ...details,
        ...context,
        ...(referralCode && { rememberedReferralCode: referralCode }),
      }),
    "protected-reservation",
    checkoutSubmitDeadline
  ).pipe(
    Effect.map((response) => updateInvalidated(response).checkout),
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
  const context = yield* remoteContext;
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
        ...context,
        provider,
        ...(encodedBilling && { billing: encodedBilling }),
        ...(renewalAuthorization && { renewalAuthorization }),
      }),
    "protected-reservation",
    checkoutSubmitDeadline
  ).pipe(
    Effect.map(updateInvalidated),
    Effect.tap(replayPaymentEffects),
    Effect.map(({ checkout }) => checkout),
    refusedCaller("unavailable")
  );
  return result;
});

export type PassPurchaseStatusViewer = "buyer" | "site";

/**
 * The pass purchase status through `PassesCheckout.refreshPurchaseStatus`.
 * Refreshing it can settle a payment, which the backend leaves here to
 * deliver.
 */
export const loadPassPurchaseStatusRemotely = Effect.fnUntraced(function* (
  orderId: OrderId,
  viewer: PassPurchaseStatusViewer,
  locale: BeginEntryPackCheckoutInput["locale"],
  preview: Effect.Success<typeof passesBackend>["preview"]
) {
  const headers = yield* currentRequestHeaders;
  const provider = yield* checkoutPaymentProviderMode;
  const refresh = withWorkspaceRpcClient(
    RequestCaller.customer(headers, locale),
    preview,
    (client) =>
      client.refreshPassPurchaseStatus({
        orderId,
        viewer,
        provider,
      }),
    "protected-reservation"
  );
  const first = yield* refresh;
  yield* replayPaymentEffects(first.result);
  if (first.result.fulfillments.length === 0) {
    return { status: first.result.status, invalidated: first.invalidated };
  }
  // The refresh settled a payment that this deployment just delivered, so
  // the status page reads the delivered purchase.
  const delivered = yield* refresh;
  yield* replayPaymentEffects(delivered.result);
  return {
    status: delivered.result.status,
    invalidated: [...first.invalidated, ...delivered.invalidated],
  };
});
