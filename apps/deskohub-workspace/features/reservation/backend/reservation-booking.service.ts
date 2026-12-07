import { EmailRecipientDomainService } from "@deskohub/email/backend/recipient-domain.service";
import { BookingDeviceConsent } from "@deskohub/workspace-backend/features/reservation/backend/booking-device-consent";
import { BookingMarketingConsent } from "@deskohub/workspace-backend/features/reservation/backend/booking-marketing-consent";
import { ReservationBooking as Booking } from "@deskohub/workspace-backend/features/reservation/backend/reservation-booking.service";
import { ReviewSandboxHolds } from "@deskohub/workspace-backend/features/review-accounts/backend/review-sandbox-holds";
import { catchRecoverableCause } from "@deskohub/workspace-backend/shared/recoverable-cause";
import { Effect, Layer, Option } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { CheckoutAnalytics } from "@/features/checkout/backend/analytics";
import { CheckoutPricingService } from "@/features/checkout/backend/checkout";
import { AnalyticsConsentLedger } from "@/features/legal/backend/analytics-consent-ledger";
import { mirrorDeviceAnalyticsConsent } from "@/features/legal/backend/analytics-consent-mirror";
import { MarketingConsentLedger } from "@/features/legal/backend/marketing-consent-ledger";
import { ReferralService } from "@/features/referrals";
import { ReviewAccounts, ReviewSandbox } from "@/features/review-accounts";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { SealedStateKeys } from "@/shared/backend/sealed-state-keys.service";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import { ReservationHolds } from "./reservation-holds.service";

export { prepareWorkspacePayState } from "@deskohub/workspace-backend/features/reservation/backend/reservation-booking.service";
export type { PayStateSubmission } from "@deskohub/workspace-domain/features/checkout/pay-state-submission";

const bookingDeviceConsent = Layer.effect(
  BookingDeviceConsent,
  Effect.map(Effect.serviceOption(AnalyticsConsentLedger), (ledger) => ({
    record: ({
      accountId,
      locale,
    }: Parameters<BookingDeviceConsent["Service"]["record"]>[0]) =>
      Option.isNone(ledger)
        ? Effect.void
        : currentRequestHeaders.pipe(
            Effect.flatMap((headers) =>
              mirrorDeviceAnalyticsConsent({
                accountId,
                cookieHeader: headers.get("cookie") ?? "",
                locale,
                source: "hydration_mirror",
              })
            ),
            Effect.asVoid,
            Effect.provideService(AnalyticsConsentLedger, ledger.value),
            catchRecoverableCause((cause) =>
              Effect.logWarning(
                "Analytics consent mirror failed; continuing the booking.",
                { cause }
              )
            )
          ),
  }))
);

export class ReservationBooking extends Booking {
  static Default = Booking.FromCapabilities.pipe(
    Layer.provide(
      Layer.mergeAll(
        bookingDeviceConsent,
        Layer.effect(
          BookingMarketingConsent,
          Effect.map(MarketingConsentLedger, (ledger) => ({
            record: (input) => ledger.record(input).pipe(Effect.asVoid),
          }))
        ),
        Layer.effect(
          ReviewSandboxHolds,
          Effect.map(Effect.serviceOption(ReviewSandbox), (sandbox) => ({
            prepareHold: (
              request: Parameters<
                ReviewSandboxHolds["Service"]["prepareHold"]
              >[0]
            ) =>
              Option.isSome(sandbox)
                ? sandbox.value.prepareHold(request)
                : Effect.die("Review booking sandbox is unavailable"),
          }))
        )
      )
    )
  );

  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        ReservationHolds.Live,
        WorkspaceDatabase.Default,
        Layer.mergeAll(
          MarketingConsentLedger.Default,
          AnalyticsConsentLedger.Default,
          ReviewAccounts.Default,
          ReviewSandbox.Default
        ).pipe(Layer.provide(WorkspaceDatabase.Default)),
        EmailRecipientDomainService.Live,
        CheckoutAnalytics.Live,
        WorkspaceDotyposLayer,
        CheckoutPricingService.Live,
        ReferralService.Live,
        SealedStateKeys.Default
      )
    )
  );
}
