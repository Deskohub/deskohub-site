import { dotyposApiTimeoutDefaultMilliseconds } from "@deskohub/dotypos";
import { Config, Duration, Effect, Layer } from "effect";
import type { WorkspaceDatabase } from "../../db/database.service";
import type { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import { WorkspaceServerAnalyticsLayer } from "../../shared/backend/analytics/workspace-server-analytics";
import { WorkspaceEmailLayer } from "../../shared/backend/config/email.config";
import { ConfiguredCloudTasksPublisher } from "../../shared/backend/queue/configured-cloud-tasks-publisher";
import {
  ContainerCalendarResources,
  ContainerGoogleCalendar,
} from "../../shared/container-calendar";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { ContainerIgloohome } from "../../shared/container-igloohome";
import { deploymentStageConfig } from "../../shared/deployment/deployment-stage.config";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import { CustomerAccountContactService } from "../account/backend/customer-account-contact.service";
import { CustomerAccountLinkRepository } from "../account/backend/customer-account-link.repository";
import { CustomerAccountSections } from "../account/backend/customer-account-sections";
import { CustomerDotyposAdapter } from "../account/backend/customer-dotypos-adapter.service";
import { CustomerProfileService } from "../account/backend/customer-profile.service";
import { PassPurchaseInvoiceDocuments } from "../accounting/accounting-document-factories";
import { AccountingDocumentSnapshots } from "../accounting/accounting-document-snapshots";
import { AccountingSnapshotKeyService } from "../accounting/accounting-snapshot-key.service";
import { AccountingStorage } from "../accounting/accounting-storage";
import { invoiceCancellationNoticesLayer } from "../accounting/backend/invoice-cancellation-notice-delivery";
import { InvoiceEmailDeliveryService } from "../accounting/backend/invoice-email-delivery.service";
import { InvoiceRepository } from "../accounting/invoice.repository";
import { InvoiceEmailDeliveryRepository } from "../accounting/invoice-email-delivery.repository";
import { CheckoutAnalyticsLive } from "../checkout/backend/analytics/checkout-analytics-live";
import { getCheckoutSubmitDeadline } from "../checkout/backend/checkout/checkout-submit-deadline";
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
import { checkoutDiscountLabels } from "../checkout/checkout-discount-labels";
import { checkoutDiscountService } from "../checkout/checkout-discount-runtime";
import {
  getCheckoutUrls,
  getProviderRuntime,
  orderHandlers,
  queueServices,
} from "../checkout/checkout-payment-runtime";
import { decideDiscountReleaseGates } from "../discounts/discount-release-flags";
import { StandaloneFeatureFlagSourcesLayer } from "../feature-flags/backend/standalone-feature-flag-sources";
import { WorkspaceFeatureFlagService } from "../feature-flags/backend/workspace-feature-flag.service";
import { CoworkPassesReleaseGate } from "../passes/backend/cowork-passes-release-gate";
import { CoworkUnlimitedAutoRenewalReleaseGate } from "../passes/backend/cowork-unlimited-auto-renewal-release-gate";
import { CustomerPasses } from "../passes/backend/customer-passes.service";
import { makeEntryPackOrderPaymentHandler } from "../passes/backend/entry-pack-order-payment-handler";
import { passPaymentTerms } from "../passes/backend/pass-payment-terms";
import { makePassPurchaseFulfillment } from "../passes/backend/pass-purchase-fulfillment";
import {
  ReferralRelease,
  ReferralService,
} from "../referrals/referral.service";
import { ReferralReleaseGate } from "../referrals/referral-release-gate";
import { AdvisoryAvailabilityInventory } from "../reservation/backend/availability-inventory";
import { GoogleCalendarWorkspaceLimitationsService } from "../reservation/backend/google-calendar-workspace-limitations.service";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { ReservationAccessRepository } from "../reservation-access/backend/reservation-access.repository";
import { ReservationAccessService } from "../reservation-access/backend/reservation-access.service";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import {
  type CustomerPassLayerSet,
  CustomerPassLayers,
} from "./customer-pass-layers";

// The container decides its release gates from the flag definitions itself.
const featureFlags = WorkspaceFeatureFlagService.Default.pipe(
  Layer.provide(StandaloneFeatureFlagSourcesLayer)
);

const release = CoworkPassesReleaseGate.Default.pipe(
  Layer.provide(featureFlags)
);

const referralRelease = Layer.effect(
  ReferralRelease,
  Effect.map(ReferralReleaseGate, (gate) => gate.isOpen)
).pipe(
  Layer.provide(ReferralReleaseGate.Default.pipe(Layer.provide(featureFlags)))
);

// Referrals read the account through the request's authentication.
const referrals = ReferralService.withLabels(checkoutDiscountLabels).pipe(
  Layer.provide(referralRelease)
);

const pricing = Layer.unwrap(
  Effect.map(decideDiscountReleaseGates, checkoutDiscountService)
).pipe(Layer.provide(featureFlags));

const documents = passPaymentTerms(
  CoworkUnlimitedAutoRenewalReleaseGate.Default.pipe(
    Layer.provide(featureFlags)
  )
);

const calendarLimitations =
  GoogleCalendarWorkspaceLimitationsService.Default.pipe(
    Layer.provide(
      Layer.merge(ContainerCalendarResources, ContainerGoogleCalendar)
    )
  );

/** The signed-in account, read through the request's authentication. */
const accountDependencies = Layer.mergeAll(
  CustomerAccountSections.Default,
  CustomerDotyposAdapter.Default,
  ReviewAccounts.Default
).pipe(
  Layer.provideMerge(CustomerAccountLinkRepository.Default),
  Layer.provideMerge(ContainerDotypos)
);

const currentAccount = CurrentCustomerAccount.Default.pipe(
  Layer.provide(accountDependencies)
);

const inventory = Layer.merge(
  AdvisoryAvailabilityInventory.Provider,
  WorkspaceReservationRepository.Default
).pipe(Layer.provideMerge(Layer.merge(ContainerDotypos, calendarLimitations)));

const accessCodes = ReservationAccessService.Default.pipe(
  Layer.provide(
    Layer.merge(
      ReservationAccessRepository.WithSecureRandom,
      ContainerIgloohome
    )
  )
);

// Paid passes are fulfilled here: their receipts and invoices are emailed
// from the container, as the website does.
const email = WorkspaceEmailLayer.pipe(
  Layer.provide(WorkspaceServerAnalyticsLayer)
);
const accountingEmail = Layer.merge(AccountingStorage.Live, email);
const invoiceEmails = Layer.mergeAll(
  InvoiceEmailDeliveryService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        accountingEmail,
        InvoiceEmailDeliveryRepository.Default,
        invoiceCancellationNoticesLayer.pipe(Layer.provide(accountingEmail))
      )
    )
  ),
  InvoiceEmailDeliveryRepository.Default,
  InvoiceRepository.Default.pipe(
    Layer.provide(PassPurchaseInvoiceDocuments.Live)
  )
).pipe(Layer.provideMerge(accountingEmail));

/**
 * Every pass purchase step's services: Nexi payments only, queue messages
 * through Cloud Tasks, and checkout analytics to PostHog.
 */
const purchases = Layer.unwrap(
  Effect.gen(function* () {
    const { providers, timeout } = yield* getProviderRuntime("nexi");
    const { paymentSession, urls } = yield* getCheckoutUrls;
    const passPurchase = Effect.flatMap(
      makePassPurchaseFulfillment,
      makeEntryPackOrderPaymentHandler
    ).pipe(Effect.provide(documents));
    const base = Layer.mergeAll(
      WorkspaceReservationRepository.Default,
      PaymentAttemptRepository.Default,
      SealedStateKeys.Default,
      calendarLimitations,
      documents,
      featureFlags,
      release,
      CheckoutAnalyticsLive,
      Layer.succeed(PaymentSessions, { start: paymentSession }),
      Layer.succeed(PaymentReturnDestination, {
        passPurchase: ({ target, orderId }) =>
          Effect.succeed(urls.passPurchaseReturnDestination(target, orderId)),
      }),
      referrals
    ).pipe(
      Layer.provideMerge(AccountingDocumentSnapshots.Default),
      Layer.provideMerge(invoiceEmails),
      Layer.provideMerge(AccountingSnapshotKeyService.Default),
      Layer.provideMerge(providers),
      Layer.provideMerge(accountDependencies)
    );
    const records = Layer.mergeAll(
      PaymentLifecycleRepository.Default,
      LatePaymentRecoveryRepository.Default,
      PayableCheckout.Default,
      LegalEvidenceEventRepository.Default,
      pricing
    ).pipe(Layer.provideMerge(base));
    const account = Layer.mergeAll(
      CurrentCustomerAccount.Default,
      CustomerProfileService.Default
    ).pipe(Layer.provideMerge(records));
    const payments = orderHandlers(
      ConfiguredCloudTasksPublisher,
      passPurchase
    ).pipe(
      Layer.provide(queueServices(ConfiguredCloudTasksPublisher)),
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

/** The pay submit's deadline from this deployment's provider timeouts. */
const submitDeadline = Effect.gen(function* () {
  const stage = yield* deploymentStageConfig;
  const dotyposTimeout = yield* Config.Number("DOTYPOS_API_TIMEOUT").pipe(
    Config.withDefault(dotyposApiTimeoutDefaultMilliseconds)
  );
  return getCheckoutSubmitDeadline(stage, dotyposTimeout);
});

/** What the container's process provides to every request. */
type ContainerServices = WorkspaceDatabase | WorkspaceDatabaseAdvisoryLock;

/**
 * The pass handlers' Layers in the API container, from backend services
 * only. Each builds per request, so provider configuration is read only when
 * a request needs it; the database comes from the container's process.
 */
export const CustomerPassContainerLayers = Layer.effect(
  CustomerPassLayers,
  Effect.map(
    Effect.context<ContainerServices>(),
    (context): CustomerPassLayerSet => {
      const process = Layer.succeedContext(context);
      const scoped = <A, E, R>(layer: Layer.Layer<A, E, R>) =>
        layer.pipe(Layer.provideMerge(process));
      return {
        purchases: {
          begin: scoped(purchases),
          availability: scoped(purchases),
          payment: scoped(purchases),
          reprice: scoped(purchases),
          status: scoped(purchases),
        },
        currentAccount: scoped(currentAccount),
        giftInvitation: scoped(accountDependencies),
        passes: CustomerPasses.Default,
        release: scoped(release),
        database: process,
        inventory: scoped(inventory),
        accessCodes: scoped(accessCodes),
        dotypos: ContainerDotypos,
        submitDeadline,
      };
    }
  )
);
