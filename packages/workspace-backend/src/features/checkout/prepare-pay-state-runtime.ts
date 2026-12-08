import { EmailRecipientDomainService } from "@deskohub/email/backend/recipient-domain.service";
import type { preparePayStateAnalyticsSchema } from "@deskohub/workspace-domain/features/checkout/prepare-pay-state-analytics";
import type { ReservationHoldCleanupSchedule } from "@deskohub/workspace-domain/features/checkout/reservation-hold-cleanup-schedule";
import { instantStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import type { PreparePayStateRequest } from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Schema } from "effect";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { catchRecoverableCause } from "../../shared/recoverable-cause";
import { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import { CustomerAccountContactService } from "../account/backend/customer-account-contact.service";
import { CustomerAccountLinkRepository } from "../account/backend/customer-account-link.repository";
import { CustomerAccountSections } from "../account/backend/customer-account-sections";
import { CustomerDotyposAdapter } from "../account/backend/customer-dotypos-adapter.service";
import { CustomerProfileService } from "../account/backend/customer-profile.service";
import { AnalyticsConsentLedger } from "../legal/backend/analytics-consent-ledger";
import {
  MarketingConsentLedger,
  MarketingConsentUnavailable,
} from "../legal/backend/marketing-consent-ledger";
import { OfficeReleaseGate } from "../office/backend/office-release-gate";
import { CoworkPassesReleaseGate } from "../passes/backend/cowork-passes-release-gate";
import { PassDayMoves } from "../passes/backend/unlimited-pass-day-moves";
import { ReferralReleaseGate } from "../referrals/referral-release-gate";
import {
  type InMemoryReferralCookie,
  RememberedReferral,
} from "../referrals/remembered-referral.service";
import { checkoutReservationAvailabilityRuntime } from "../reservation/availability-rpc-handlers";
import { BookingDeviceConsent } from "../reservation/backend/booking-device-consent";
import { BookingMarketingConsent } from "../reservation/backend/booking-marketing-consent";
import { OvernightStayReleaseGate } from "../reservation/backend/overnight-stay-release-gate";
import { ReservationBooking } from "../reservation/backend/reservation-booking.service";
import {
  enqueueReservationHoldCleanup,
  ReservationHolds,
} from "../reservation/backend/reservation-holds.service";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { ReviewSandboxHolds } from "../review-accounts/backend/review-sandbox-holds";
import { OpenSpaceTableMoves } from "../team-table/backend/open-space-table-moves";
import { TeamTableHoldClaims } from "../team-table/backend/team-table-hold-claims";
import { TeamTableReleaseGate } from "../team-table/backend/team-table-release-gate";
import { CheckoutAnalytics } from "./backend/analytics/checkout-analytics.service";
import { ReservationHoldCleanupScheduleService as QueuedHoldCleanupSchedule } from "./backend/holds/reservation-hold-cleanup-queue.service";
import { ReservationHoldCleanupScheduleService } from "./backend/holds/reservation-hold-cleanup-scheduler";
import { WorkspaceTableAssignmentService } from "./backend/reservation/workspace-table-assignment.service";
import {
  checkoutAccountAuthentication,
  checkoutDiscountRuntime,
} from "./checkout-discount-runtime";

export const collectHoldCleanup = (
  schedules: ReservationHoldCleanupSchedule[]
) =>
  Layer.succeed(ReservationHoldCleanupScheduleService, {
    enqueueCleanup: (schedule) =>
      Effect.sync(() => {
        schedules.push(schedule);
      }),
  });

/**
 * Enqueues the hold cleanups a call collected once it has finished, to the
 * `QueuePublisher` the caller runs with. A cleanup that cannot be enqueued is
 * logged, not failed: the reservation-holds sweep still releases the hold.
 */
export const enqueueCollectedHoldCleanup = (
  schedules: readonly ReservationHoldCleanupSchedule[]
) =>
  Effect.forEach(schedules, enqueueReservationHoldCleanup, {
    discard: true,
  }).pipe(
    Effect.provide(QueuedHoldCleanupSchedule.Default),
    catchRecoverableCause(() =>
      Effect.logWarning("Reservation hold cleanup could not be scheduled")
    )
  );

const account = CustomerAccountContactService.Default.pipe(
  Layer.provide(CustomerProfileService.Default),
  Layer.provideMerge(CurrentCustomerAccount.Default),
  Layer.provideMerge(CustomerAccountSections.Default),
  Layer.provide(CustomerAccountLinkRepository.Default),
  Layer.provide(CustomerDotyposAdapter.Default),
  Layer.provide(checkoutAccountAuthentication)
);

type BookingAnalyticsEvent =
  (typeof preparePayStateAnalyticsSchema.Type)[number];

const collectBookingAnalytics = (events: BookingAnalyticsEvent[]) =>
  Layer.succeed(CheckoutAnalytics, {
    reservationStarted: ({ reservation, timestamp }) =>
      Effect.sync(() => {
        events.push({
          _tag: "ReservationStarted",
          reservationId: reservation.id,
          timestamp,
        });
      }),
    reservationAbandoned: () => Effect.void,
    reservationCompleted: () => Effect.void,
    reservationFulfilled: () => Effect.void,
    paymentStarted: () => Effect.void,
    paymentCompleted: () => Effect.void,
    paymentAbandoned: () => Effect.void,
    paymentFailed: () => Effect.void,
    availabilityResult: (event) =>
      Effect.sync(() => {
        events.push({ ...event, _tag: "AvailabilityResult" });
      }),
    prePaymentOutcome: (event) =>
      Effect.sync(() => {
        events.push({ ...event, _tag: "PrePaymentOutcome" });
      }),
  });

const bookingDeviceConsent = (
  consent: (typeof PreparePayStateRequest.Type)["analyticsConsent"]
) => {
  if (consent === undefined) {
    return Layer.succeed(BookingDeviceConsent, { record: () => Effect.void });
  }
  return Layer.effect(
    BookingDeviceConsent,
    Effect.map(AnalyticsConsentLedger, (ledger) => ({
      record: ({ accountId }) =>
        ledger
          .mirror({
            accountId,
            decision: consent.decision,
            locale: consent.locale,
            decidedAt: Option.flatMap(
              Option.fromNullishOr(consent.decidedAt),
              (value) =>
                Option.map(
                  Schema.decodeUnknownOption(instantStringSchema)(value),
                  Temporal.Instant.from
                )
            ),
            source: "hydration_mirror",
          })
          .pipe(
            Effect.asVoid,
            catchRecoverableCause((cause) =>
              Effect.logWarning(
                "Analytics consent mirror failed; continuing the booking.",
                { cause }
              )
            )
          ),
    }))
  ).pipe(
    Layer.provide(
      AnalyticsConsentLedger.withPrivacyDocument(() => consent.documentHash)
    )
  );
};

export const preparePayStateRuntime = (
  input: typeof PreparePayStateRequest.Type,
  referralCookie: InMemoryReferralCookie,
  events: BookingAnalyticsEvent[],
  schedules: ReservationHoldCleanupSchedule[]
) => {
  const { release, marketingDocumentHash } = input;
  const gates = Layer.mergeAll(
    Layer.succeed(CoworkPassesReleaseGate, {
      isOpen: Effect.succeed(release.coworkPasses),
      decision: Effect.succeed(release.coworkPasses),
    }),
    Layer.succeed(ReferralReleaseGate, {
      isOpen: Effect.succeed(release.referrals),
      decision: Effect.succeed(release.referrals),
    }),
    Layer.succeed(OfficeReleaseGate, {
      isOpen: Effect.succeed(release.office),
      decision: Effect.succeed(release.office),
    }),
    Layer.succeed(TeamTableReleaseGate, {
      isOpen: Effect.succeed(release.teamTable),
      decision: Effect.succeed(release.teamTable),
    }),
    Layer.succeed(OvernightStayReleaseGate, {
      isOpen: Effect.succeed(release.overnight),
      decision: Effect.succeed(release.overnight),
    })
  );
  const holds = ReservationHolds.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        WorkspaceTableAssignmentService.Default,
        TeamTableHoldClaims.Default,
        collectHoldCleanup(schedules)
      )
    ),
    Layer.provideMerge(checkoutReservationAvailabilityRuntime(release)),
    Layer.provide(OpenSpaceTableMoves.Default),
    Layer.provide(PassDayMoves.Default),
    Layer.provide(WorkspaceReservationRepository.Default)
  );
  const marketing = Layer.effect(
    BookingMarketingConsent,
    Effect.map(MarketingConsentLedger, (ledger) => ({
      record: (record) =>
        marketingDocumentHash === undefined
          ? Effect.fail(
              new MarketingConsentUnavailable({
                cause: "Missing marketing document version.",
              })
            )
          : ledger.record({ ...record, documentHash: marketingDocumentHash }),
    }))
  ).pipe(Layer.provide(MarketingConsentLedger.Default));
  return Layer.merge(
    ReservationBooking.FromCapabilities.pipe(
      Layer.provide(
        Layer.mergeAll(
          holds,
          ReviewSandboxHolds.Default,
          EmailRecipientDomainService.Live,
          bookingDeviceConsent(input.analyticsConsent),
          marketing
        )
      )
    ),
    RememberedReferral.inMemory(referralCookie)
  ).pipe(
    Layer.provideMerge(account),
    Layer.provide(checkoutDiscountRuntime(release)),
    Layer.provide(gates),
    Layer.provide(collectBookingAnalytics(events)),
    Layer.provide(ContainerDotypos)
  );
};
