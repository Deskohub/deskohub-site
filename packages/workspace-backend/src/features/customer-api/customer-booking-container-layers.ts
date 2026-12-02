import { EmailRecipientDomainService } from "@deskohub/email/backend/recipient-domain.service";
import { isEarlyPerformanceRequestRequired } from "@deskohub/workspace-domain/features/legal/early-performance";
import { Context, Duration, Effect, Layer, Option } from "effect";
import { WorkspaceDatabase } from "../../db/database.service";
import type { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import { ConfiguredCloudTasksPublisher } from "../../shared/backend/queue/configured-cloud-tasks-publisher";
import {
  ContainerCalendarResources,
  ContainerCheckoutGoogleCalendar,
  ContainerGoogleCalendar,
} from "../../shared/container-calendar";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import { SharedSnapshotLoadFailure } from "../../shared/snapshot-load-failure";
import { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import { CustomerAccountLinkRepository } from "../account/backend/customer-account-link.repository";
import { CustomerAccountSections } from "../account/backend/customer-account-sections";
import { CustomerAuthentication } from "../account/backend/customer-authentication.service";
import { AccountingDocumentSnapshots } from "../accounting/accounting-document-snapshots";
import { AccountingSnapshotKeyService } from "../accounting/accounting-snapshot-key.service";
import { makeAccountingDocumentSnapshot } from "../accounting/reservation-accounting-snapshot";
import { CheckoutAnalyticsLive } from "../checkout/backend/analytics/checkout-analytics-live";
import { makeCheckoutServiceLayer } from "../checkout/backend/checkout/checkout.service";
import { CheckoutPricingService } from "../checkout/backend/checkout/checkout-pricing.service";
import { CheckoutReferralService } from "../checkout/backend/checkout/checkout-referral.service";
import { PayableCheckout } from "../checkout/backend/checkout/payable-checkout.service";
import { PaymentPageProviderStatus } from "../checkout/backend/checkout/payment-page-provider-status";
import { FioAccounts } from "../checkout/backend/fio/fio-accounts.service";
import { ReservationHoldCleanupScheduleService } from "../checkout/backend/holds/reservation-hold-cleanup-queue.service";
import { LatePaymentRecoveryRepository } from "../checkout/backend/repositories/late-payment-recovery.repository";
import { LegalEvidenceEventRepository } from "../checkout/backend/repositories/legal-evidence-event.repository";
import { PaymentAttemptRepository } from "../checkout/backend/repositories/payment-attempt.repository";
import { PaymentLifecycleRepository } from "../checkout/backend/repositories/payment-lifecycle.repository";
import { QrPaymentRepository } from "../checkout/backend/repositories/qr-payment.repository";
import { WorkspaceTableAssignmentService } from "../checkout/backend/reservation/workspace-table-assignment.service";
import { checkoutDiscountLabels } from "../checkout/checkout-discount-labels";
import { checkoutDiscountService } from "../checkout/checkout-discount-runtime";
import {
  getCheckoutUrls,
  getProviderRuntime,
  orderHandlers,
  queueServices,
} from "../checkout/checkout-payment-runtime";
import { decideDiscountReleaseGates } from "../discounts/discount-release-decision";
import { StandaloneFeatureFlagSourcesLayer } from "../feature-flags/backend/standalone-feature-flag-sources";
import { WorkspaceFeatureFlagService } from "../feature-flags/backend/workspace-feature-flag.service";
import { PublishedMarketingConsentLedger } from "../legal/backend/published-marketing-consent-ledger";
import { getPaymentSubmitLegalEvidence } from "../legal/payment-submit-evidence";
import { MeetingRoomReleaseGateForRun } from "../meeting-room/backend/meeting-room-release-gate-run";
import { OfficeReleaseGateForRun } from "../office/backend/office-release-gate-run";
import {
  CoworkPassesReleaseGate,
  CoworkPassesReleaseGateForRun,
} from "../passes/backend/cowork-passes-release-gate";
import { PassDayMoves } from "../passes/backend/unlimited-pass-day-moves";
import {
  ReferralRelease,
  ReferralService,
} from "../referrals/referral.service";
import { ReferralReleaseGate } from "../referrals/referral-release-gate";
import { ReferralReleaseGateForRun } from "../referrals/referral-release-gate-run";
import { AvailabilityClaims } from "../reservation/backend/availability-claims";
import { AdvisoryAvailabilityInventory } from "../reservation/backend/availability-inventory";
import { BookingDeviceConsent } from "../reservation/backend/booking-device-consent";
import { BookingMarketingConsent } from "../reservation/backend/booking-marketing-consent";
import { GoogleCalendarWorkspaceLimitationsService } from "../reservation/backend/google-calendar-workspace-limitations.service";
import { OvernightStayReleaseGateForRun } from "../reservation/backend/overnight-stay-release-gate-run";
import { ReservationBooking } from "../reservation/backend/reservation-booking.service";
import { ReservationHolds } from "../reservation/backend/reservation-holds.service";
import {
  AvailabilityGates,
  WorkspaceAvailabilityLive,
} from "../reservation/backend/workspace-availability.service";
import { localWorkspaceAvailabilityLoads } from "../reservation/backend/workspace-availability-loads";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import type { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { ReviewSandboxHolds } from "../review-accounts/backend/review-sandbox-holds";
import { OpenSpaceTableMoves } from "../team-table/backend/open-space-table-moves";
import { TeamTableHoldClaims } from "../team-table/backend/team-table-hold-claims";
import { TeamTableInventory } from "../team-table/backend/team-table-inventory";
import { TeamTableReleaseGate } from "../team-table/backend/team-table-release-gate";
import { TeamTableReleaseGateForRun } from "../team-table/backend/team-table-release-gate-run";
import {
  CustomerBookingCatalogLayers,
  CustomerBookingCheckoutLayers,
} from "./customer-booking-request-layers";
import { customerCheckoutOperationsLayer } from "./customer-checkout-operations.service";

/** Release gates over the process's flag sources, decided once per build. */
const releases = {
  coworkPasses: CoworkPassesReleaseGateForRun.pipe(
    Layer.provide(StandaloneFeatureFlagSourcesLayer)
  ),
  meetingRoom: MeetingRoomReleaseGateForRun.pipe(
    Layer.provide(StandaloneFeatureFlagSourcesLayer)
  ),
  office: OfficeReleaseGateForRun.pipe(
    Layer.provide(StandaloneFeatureFlagSourcesLayer)
  ),
  overnightStay: OvernightStayReleaseGateForRun.pipe(
    Layer.provide(StandaloneFeatureFlagSourcesLayer)
  ),
  referral: ReferralReleaseGateForRun.pipe(
    Layer.provide(StandaloneFeatureFlagSourcesLayer)
  ),
  teamTable: TeamTableReleaseGateForRun.pipe(
    Layer.provide(StandaloneFeatureFlagSourcesLayer)
  ),
};

const limitations = (calendar: typeof ContainerGoogleCalendar) =>
  GoogleCalendarWorkspaceLimitationsService.Default.pipe(
    Layer.provide(Layer.merge(ContainerCalendarResources, calendar))
  );

const providerInventory = AdvisoryAvailabilityInventory.Provider.pipe(
  Layer.provide(
    Layer.merge(ContainerDotypos, limitations(ContainerGoogleCalendar))
  )
);

/** Reads the provider inventory, built from configuration on each read. */
const readInventory = <A, E>(
  operation: string,
  read: (
    inventory: AdvisoryAvailabilityInventory["Service"]
  ) => Effect.Effect<A, E>
) =>
  Effect.scoped(
    Layer.build(providerInventory).pipe(
      Effect.mapError(
        (cause) =>
          new SharedSnapshotLoadFailure({
            service: "availability-inventory",
            operation,
            cause,
          })
      ),
      Effect.flatMap((built) =>
        read(Context.get(built, AdvisoryAvailabilityInventory))
      )
    )
  );

/**
 * The advisory snapshots, read straight from Dotypos and Google Calendar.
 * A provider that isn't configured fails only the read, as unavailable.
 */
const inventory = Layer.succeed(AdvisoryAvailabilityInventory, {
  tables: readInventory("getTables", (inventory) => inventory.tables),
  listActiveReservationsOverlapping: (interval) =>
    readInventory("listActiveReservationsOverlapping", (inventory) =>
      inventory.listActiveReservationsOverlapping(interval)
    ),
  listLimitations: (query) =>
    readInventory("listLimitations", (inventory) =>
      inventory.listLimitations(query)
    ),
});

/** Availability gates read from the gates in scope; an absent gate is closed. */
const availabilityGates = Layer.effect(
  AvailabilityGates,
  Effect.gen(function* () {
    const coworkPasses = yield* Effect.serviceOption(CoworkPassesReleaseGate);
    const teamTable = yield* Effect.serviceOption(TeamTableReleaseGate);
    return {
      coworkPasses: Option.match(coworkPasses, {
        onNone: () => Effect.succeed(false),
        onSome: (gate) => gate.isOpen,
      }),
      teamTable: Option.match(teamTable, {
        onNone: () => Effect.succeed(false),
        onSome: (gate) => gate.isOpen,
      }),
    };
  })
);

const payableCheckout = PayableCheckout.Default.pipe(
  Layer.provide(
    Layer.merge(PaymentAttemptRepository.Default, ContainerDotypos)
  ),
  Layer.provideMerge(SealedStateKeys.Default)
);

/** Advisory availability over the shared snapshots and the stored holds. */
const availabilityService = WorkspaceAvailabilityLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      inventory,
      AvailabilityClaims.Default,
      TeamTableInventory.Default,
      availabilityGates,
      limitations(ContainerCheckoutGoogleCalendar)
    )
  ),
  Layer.provideMerge(ContainerDotypos)
);

/** Discounts, behind their release gates decided from feature flags. */
const discounts = Layer.unwrap(
  Effect.map(decideDiscountReleaseGates, checkoutDiscountService)
).pipe(
  Layer.provide(
    WorkspaceFeatureFlagService.Default.pipe(
      Layer.provide(StandaloneFeatureFlagSourcesLayer)
    )
  )
);

const referralRelease = Layer.effect(
  ReferralRelease,
  Effect.map(ReferralReleaseGate, (gate) => gate.isOpen)
);

/** Referrals for the request's authenticated customer. */
const referrals = ReferralService.withLabels(checkoutDiscountLabels).pipe(
  Layer.provide(CustomerAccountSections.ForProvidedAuthentication),
  Layer.provide(CustomerAccountLinkRepository.Default),
  Layer.provide(referralRelease),
  Layer.provide(ContainerDotypos)
);

const pricing = CheckoutPricingService.Default.pipe(
  Layer.provide(discounts),
  Layer.provide(referrals)
);

/** Anonymous pricing: the catalog prices and any public sale. */
const anonymousPricing = pricing.pipe(
  Layer.provide(
    Layer.succeed(CustomerAuthentication, { currentUser: Effect.succeed(null) })
  )
);

const checkoutReferral = CheckoutReferralService.Default.pipe(
  Layer.provide(Layer.mergeAll(referrals, pricing, payableCheckout))
);

/** Reservation holds, with cleanup scheduled through the request's queue. */
const holds = ReservationHolds.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      WorkspaceTableAssignmentService.Default,
      TeamTableHoldClaims.Default,
      ReservationHoldCleanupScheduleService.Default,
      CheckoutAnalyticsLive
    )
  ),
  Layer.provideMerge(availabilityService),
  Layer.provide(OpenSpaceTableMoves.Default),
  Layer.provide(PassDayMoves.Default),
  Layer.provide(WorkspaceReservationRepository.Default),
  Layer.provide(releases.coworkPasses)
);

/** A native client has no browser consent to mirror. */
const bookingDeviceConsent = Layer.succeed(BookingDeviceConsent, {
  record: () => Effect.void,
});

const bookingMarketingConsent = Layer.effect(
  BookingMarketingConsent,
  Effect.map(PublishedMarketingConsentLedger, (ledger) => ({
    record: (input) => ledger.record(input).pipe(Effect.asVoid),
  }))
).pipe(Layer.provide(PublishedMarketingConsentLedger.Default));

const reservationBooking = ReservationBooking.FromCapabilities.pipe(
  Layer.provide(
    Layer.mergeAll(
      holds,
      CheckoutAnalyticsLive,
      pricing,
      EmailRecipientDomainService.Live,
      bookingMarketingConsent,
      bookingDeviceConsent,
      ReviewSandboxHolds.Default
    ).pipe(
      Layer.provideMerge(Layer.merge(ContainerDotypos, SealedStateKeys.Default))
    )
  )
);

/** Submits a checkout for payment through the configured provider. */
const checkout = Layer.unwrap(
  Effect.gen(function* () {
    // Mock payment stays off in the container.
    const { providers, timeout } = yield* getProviderRuntime("nexi");
    const urls = yield* getCheckoutUrls;
    return makeCheckoutServiceLayer({
      ...urls,
      earlyPerformanceRequired: isEarlyPerformanceRequestRequired,
      legalEvidence: getPaymentSubmitLegalEvidence,
      accountingSnapshot: makeAccountingDocumentSnapshot,
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          LegalEvidenceEventRepository.Default,
          CustomerAccountSections.ForProvidedAuthentication,
          CheckoutAnalyticsLive,
          orderHandlers(ConfiguredCloudTasksPublisher),
          PaymentPageProviderStatus.withVerificationTimeout(
            Duration.millis(timeout)
          ),
          pricing,
          releases.coworkPasses,
          FioAccounts.Default
        )
      ),
      Layer.provideMerge(
        Layer.mergeAll(
          PaymentLifecycleRepository.Default,
          QrPaymentRepository.Default,
          LatePaymentRecoveryRepository.Default
        )
      ),
      Layer.provideMerge(
        AccountingDocumentSnapshots.Default.pipe(
          Layer.provide(AccountingSnapshotKeyService.Default)
        )
      ),
      Layer.provide(payableCheckout),
      Layer.provide(queueServices(ConfiguredCloudTasksPublisher)),
      Layer.provide(
        Layer.mergeAll(
          WorkspaceReservationRepository.Default,
          PaymentAttemptRepository.Default
        )
      ),
      Layer.provide(providers),
      Layer.provide(SealedStateKeys.Default),
      Layer.provide(ContainerDotypos)
    );
  })
);

/** The services the request's session and the backend give a Layer. */
type Ambient =
  | WorkspaceDatabase
  | WorkspaceDatabaseAdvisoryLock
  | ReviewAccounts
  | CustomerAuthentication;

const captureAmbient = Effect.map(Effect.context<Ambient>(), (context) =>
  Layer.succeedContext(context)
);

/** Submits a checkout for the request's customer. */
const requestCheckout = Layer.unwrap(
  Effect.map(captureAmbient, (ambient) => checkout.pipe(Layer.provide(ambient)))
);

/** Holds, discount codes and price acceptance for the request's customer. */
const operations = Layer.unwrap(
  Effect.gen(function* () {
    const ambient = yield* captureAmbient;
    const withAmbient = <A, E, R>(layer: Layer.Layer<A, E, R>) =>
      layer.pipe(Layer.provide(ambient));
    return customerCheckoutOperationsLayer({
      reservationBooking: withAmbient(
        reservationBooking.pipe(
          Layer.provide(referrals),
          Layer.provide(CurrentCustomerAccount.ForProvidedAuthentication)
        )
      ),
      referrals: withAmbient(referrals),
      pricing: withAmbient(pricing),
      checkoutReferral: withAmbient(checkoutReferral),
      payableCheckout: withAmbient(payableCheckout),
      reservations: withAmbient(WorkspaceReservationRepository.Default),
      database: Layer.succeed(WorkspaceDatabase, yield* WorkspaceDatabase),
    });
  })
).pipe(Layer.provide(ConfiguredCloudTasksPublisher));

/**
 * The customer API's booking catalog and checkout Layers over the backend's
 * live services, for the API container. Providers build from configuration
 * only when a request first uses them, so the process starts without them.
 * The database, its advisory lock and the review accounts come from the
 * container's backend.
 */
export const CustomerBookingContainerLayers = Layer.unwrap(
  Effect.gen(function* () {
    const backend = Layer.succeedContext(
      yield* Effect.context<
        WorkspaceDatabase | WorkspaceDatabaseAdvisoryLock | ReviewAccounts
      >()
    );
    const withBackend = <A, E, R>(layer: Layer.Layer<A, E, R>) =>
      layer.pipe(Layer.provide(backend));
    return Layer.mergeAll(
      Layer.succeed(CustomerBookingCatalogLayers, {
        pricing: withBackend(anonymousPricing),
        inventory,
        availability: withBackend(
          Layer.mergeAll(availabilityService, payableCheckout).pipe(
            Layer.provide(
              Layer.merge(releases.coworkPasses, releases.teamTable)
            )
          )
        ),
        availabilityLoads: localWorkspaceAvailabilityLoads,
        sealedStateKeys: SealedStateKeys.Default,
        entryPackQuote: Layer.mergeAll(
          releases.coworkPasses,
          CurrentCustomerAccount.ForProvidedAuthentication,
          backend
        ),
        teamTableRelease: releases.teamTable,
        releases: {
          meetingRoom: releases.meetingRoom,
          office: releases.office,
          overnightStay: releases.overnightStay,
          referral: releases.referral,
        },
      }),
      Layer.succeed(CustomerBookingCheckoutLayers, {
        operations: withBackend(operations),
        checkout: withBackend(requestCheckout),
        inventory,
        passes: releases.coworkPasses,
        releases: {
          office: releases.office,
          overnightStay: releases.overnightStay,
          referral: releases.referral,
        },
      })
    );
  })
);

/**
 * The booking services themselves, for a surface that calls them directly,
 * such as the agent tools: availability, prices without a remembered
 * referral, the booking of a selection, and the release gates they read.
 * Providers build when a request first uses them.
 */
export const CustomerBookingContainerServices = Layer.unwrap(
  Effect.gen(function* () {
    const backend = Layer.succeedContext(
      yield* Effect.context<
        WorkspaceDatabase | WorkspaceDatabaseAdvisoryLock | ReviewAccounts
      >()
    );
    return Layer.mergeAll(
      availabilityService,
      reservationBooking,
      anonymousPricing,
      inventory
    ).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          releases.coworkPasses,
          releases.office,
          releases.overnightStay,
          releases.referral,
          releases.teamTable
        )
      ),
      Layer.provide(backend)
    );
  })
);
