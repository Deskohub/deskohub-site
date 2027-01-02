import { Effect, Layer } from "effect";
import {
  ContainerCalendarResources,
  ContainerGoogleCalendar,
} from "../../shared/container-calendar";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import { AdvisoryAvailabilityInventory } from "../reservation/backend/availability-inventory";
import { GoogleCalendarWorkspaceLimitationsService } from "../reservation/backend/google-calendar-workspace-limitations.service";
import { ReservationRecords } from "../reservation/backend/reservation-records";
import type { SeatingMapReleaseGate } from "../reservation/backend/seating-map-release-gate";
import { ReservationInviteeEmailKeys } from "../reservation-invitees/backend/reservation-invitee-email-keys.service";
import { ReservationInvitees } from "../reservation-invitees/backend/reservation-invitees.service";
import { LatePaymentVerificationService } from "./backend/payment/late-payment-verification.service";
import { ProviderPaymentFinalizationService } from "./backend/payment/provider-payment-finalization.service";
import {
  type PaymentChannel,
  paymentFinalizationRuntime,
  paymentRecords,
} from "./checkout-payment-runtime";

const inventory = AdvisoryAvailabilityInventory.Provider.pipe(
  Layer.provide(
    GoogleCalendarWorkspaceLimitationsService.Default.pipe(
      Layer.provide(
        Layer.merge(ContainerCalendarResources, ContainerGoogleCalendar)
      )
    )
  )
);

/**
 * What reading an order's payment status runs on, for the website and the
 * app. A status read can finalize a payment, so it settles through the same
 * assembly as checkout. `timeout` bounds one provider request.
 */
export const paymentStatusServices = <AE, AR, SE, SR, HR>(input: {
  readonly channel: PaymentChannel<AE, AR, never, never, HR>;
  readonly seatingMap: Layer.Layer<SeatingMapReleaseGate, SE, SR>;
}) =>
  Effect.map(
    paymentFinalizationRuntime(input.channel),
    ({ timeout, layer }) => ({
      timeout,
      layer: Layer.mergeAll(
        ProviderPaymentFinalizationService.Default,
        LatePaymentVerificationService.Default,
        ReservationRecords.Provider,
        inventory,
        ReservationInvitees.OverDatabaseAndKeys.pipe(
          Layer.provide(ReservationInviteeEmailKeys.OverSealedStateKeys)
        ),
        input.seatingMap
      ).pipe(
        Layer.provideMerge(layer),
        Layer.provideMerge(paymentRecords),
        Layer.provideMerge(SealedStateKeys.Default),
        Layer.provideMerge(ContainerDotypos)
      ),
    })
  );
