import { Context, Data, Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../../db/database.service";
import type { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import { WorkspaceServerAnalyticsLayer } from "../../shared/backend/analytics/workspace-server-analytics";
import { makeWorkspaceEmailLayer } from "../../shared/backend/config/email.config";
import {
  ContainerCalendarResources,
  ContainerGoogleCalendar,
} from "../../shared/container-calendar";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { ContainerIgloohome } from "../../shared/container-igloohome";
import { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import { CustomerAccountLinkRepository } from "../account/backend/customer-account-link.repository";
import { CustomerAccountSections } from "../account/backend/customer-account-sections";
import { CustomerDotyposAdapter } from "../account/backend/customer-dotypos-adapter.service";
import { PassPurchaseInvoiceDocuments } from "../accounting/accounting-document-factories";
import { AccountingSnapshotKeyService } from "../accounting/accounting-snapshot-key.service";
import { AccountingStorage } from "../accounting/accounting-storage";
import { invoiceCancellationNoticesLayer } from "../accounting/backend/invoice-cancellation-notice-delivery";
import { InvoiceEmailDeliveryService } from "../accounting/backend/invoice-email-delivery.service";
import { InvoiceRepository } from "../accounting/invoice.repository";
import { InvoiceCancellationService } from "../accounting/invoice-cancellation.service";
import { InvoiceEmailDeliveryRepository } from "../accounting/invoice-email-delivery.repository";
import { CheckoutAnalyticsDefault } from "../checkout/backend/analytics/checkout-analytics-live";
import { ReservationAnalyticsPerson } from "../checkout/backend/analytics/reservation-analytics-person";
import { configuredCheckoutSubmitDeadline } from "../checkout/backend/checkout/configured-checkout-submit-deadline";
import { checkoutDiscountLabels } from "../checkout/checkout-discount-labels";
import { checkoutDiscountService } from "../checkout/checkout-discount-runtime";
import { containerPaymentChannel } from "../checkout/container-payment-channel";
import { decideDiscountReleaseGates } from "../discounts/discount-release-decision";
import { StandaloneFeatureFlagSourcesLayer } from "../feature-flags/backend/standalone-feature-flag-sources";
import { WorkspaceFeatureFlagService } from "../feature-flags/backend/workspace-feature-flag.service";
import { AnalyticsConsentLedger } from "../legal/backend/analytics-consent-ledger";
import { publishedPaymentDocuments } from "../legal/published-payment-documents";
import { CoworkPassesReleaseGate } from "../passes/backend/cowork-passes-release-gate";
import { CoworkUnlimitedAutoRenewalReleaseGate } from "../passes/backend/cowork-unlimited-auto-renewal-release-gate";
import { CustomerPasses } from "../passes/backend/customer-passes.service";
import { makeEntryPackOrderPaymentHandler } from "../passes/backend/entry-pack-order-payment-handler";
import { makePassPurchaseFulfillment } from "../passes/backend/pass-purchase-fulfillment";
import { passCheckoutServices } from "../passes/pass-checkout-services";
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
import type { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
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

const unlimitedAutoRenewalRelease =
  CoworkUnlimitedAutoRenewalReleaseGate.Default.pipe(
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

// The discount gates are decided only when a step first prices.
const pricing = Layer.unwrap(
  Effect.map(decideDiscountReleaseGates, checkoutDiscountService)
).pipe(Layer.provide(featureFlags));

const documents = publishedPaymentDocuments(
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

const renewalManagement = (database: Layer.Layer<WorkspaceDatabase>) =>
  Layer.mergeAll(
    CustomerAccountSections.ForProvidedAuthentication,
    makeWorkspaceEmailLayer(database).pipe(
      Layer.provide(WorkspaceServerAnalyticsLayer)
    )
  ).pipe(Layer.provideMerge(database));

/** The signed-in account, read through the request's authentication. */
const accountDependencies = Layer.mergeAll(
  CustomerAccountSections.Default,
  CustomerDotyposAdapter.Default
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

/** What the Unlimited start dates read: no checkout or payment services. */
const availability = Layer.mergeAll(
  featureFlags,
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

const checkoutAnalytics = CheckoutAnalyticsDefault.pipe(
  Layer.provide(
    Layer.merge(
      WorkspaceServerAnalyticsLayer,
      ReservationAnalyticsPerson.Default.pipe(
        Layer.provide(
          Layer.merge(
            WorkspaceReservationRepository.Default,
            AnalyticsConsentLedger.Default
          )
        )
      )
    )
  )
);

/**
 * Paid passes are fulfilled here: their receipts and invoices are emailed
 * from the container, as the website does, over the process's database.
 */
const invoiceEmails = (database: Layer.Layer<WorkspaceDatabase>) => {
  const accountingEmail = Layer.merge(
    AccountingStorage.Default,
    makeWorkspaceEmailLayer(database).pipe(
      Layer.provide(WorkspaceServerAnalyticsLayer)
    )
  );
  const cancellationNotices = invoiceCancellationNoticesLayer.pipe(
    Layer.provide(accountingEmail)
  );
  return Layer.mergeAll(
    InvoiceEmailDeliveryService.Default.pipe(
      Layer.provide(
        Layer.mergeAll(
          accountingEmail,
          InvoiceEmailDeliveryRepository.Default,
          cancellationNotices
        )
      )
    ),
    InvoiceCancellationService.Default.pipe(
      Layer.provide(
        Layer.mergeAll(
          accountingEmail,
          InvoiceEmailDeliveryRepository.Default,
          cancellationNotices
        )
      )
    ),
    InvoiceEmailDeliveryRepository.Default,
    InvoiceRepository.Default.pipe(
      Layer.provide(PassPurchaseInvoiceDocuments.Live)
    )
  ).pipe(Layer.provideMerge(accountingEmail));
};

/** Every pass purchase step's services, as the website's checkout has them. */
const purchases = (database: Layer.Layer<WorkspaceDatabase>) =>
  passCheckoutServices({
    channel: {
      ...containerPaymentChannel,
      analytics: checkoutAnalytics,
      passPurchase: Effect.flatMap(
        makePassPurchaseFulfillment,
        makeEntryPackOrderPaymentHandler
      ).pipe(Effect.provide(documents)),
    },
    buyer: accountDependencies,
    offer: Layer.mergeAll(documents, featureFlags, release, referrals).pipe(
      Layer.provideMerge(invoiceEmails(database)),
      Layer.provideMerge(AccountingSnapshotKeyService.Default)
    ),
    pricing,
  });

/** A pass service whose Layer couldn't be built, such as from configuration. */
export class CustomerPassServicesUnavailable extends Data.TaggedError(
  "CustomerPassServicesUnavailable"
)<{ readonly cause: unknown }> {}

/**
 * Answers a Layer's build failure as unavailable, so a configuration error
 * never reads as the customer's invalid input.
 */
const unavailableOnFailure = <A, E, R>(
  layer: Layer.Layer<A, E, R>
): Layer.Layer<A, CustomerPassServicesUnavailable, R> =>
  layer.pipe(
    Layer.catchCause(
      (cause): Layer.Layer<A, CustomerPassServicesUnavailable> =>
        Layer.unwrap(
          Effect.fail(new CustomerPassServicesUnavailable({ cause }))
        )
    )
  );

/** What the container's process provides to every request. */
type ContainerServices =
  | WorkspaceDatabase
  | WorkspaceDatabaseAdvisoryLock
  | ReviewAccounts;

/**
 * The pass handlers' Layers in the API container, from backend services
 * only. Each builds per request, so provider configuration is read only when
 * a request needs it; the database comes from the container's process.
 */
export const CustomerPassContainerLayers = Layer.effect(
  CustomerPassLayers,
  Effect.gen(function* () {
    const processContext = yield* Effect.context<ContainerServices>();
    const submitDeadline = yield* Effect.cached(
      configuredCheckoutSubmitDeadline
    );
    const processServices = Layer.succeedContext(processContext);
    const database = Layer.succeed(
      WorkspaceDatabase,
      Context.get(processContext, WorkspaceDatabase)
    );
    const perRequest = <A, E, R>(layer: Layer.Layer<A, E, R>) =>
      unavailableOnFailure(layer.pipe(Layer.provide(processServices)));
    const purchase = perRequest(
      purchases(database).pipe(Layer.provideMerge(processServices))
    );
    return {
      purchases: {
        begin: purchase,
        availability: perRequest(
          availability.pipe(Layer.provideMerge(processServices))
        ),
        payment: purchase,
        reprice: purchase,
        status: purchase,
      },
      currentAccount: perRequest(currentAccount),
      giftInvitation: perRequest(accountDependencies),
      passes: CustomerPasses.Default,
      release,
      unlimitedAutoRenewalRelease: perRequest(unlimitedAutoRenewalRelease),
      renewalManagement: perRequest(renewalManagement(database)),
      database,
      inventory: perRequest(inventory),
      accessCodes: perRequest(accessCodes),
      dotypos: unavailableOnFailure(ContainerDotypos),
      submitDeadline,
    } satisfies CustomerPassLayerSet;
  })
);
