import { Effect, Layer } from "effect";
import { StandaloneFeatureFlagSourcesLayer } from "../feature-flags/backend/standalone-feature-flag-sources";
import { SeatingMapReleaseGate } from "../reservation/backend/seating-map-release-gate";
import { ReviewSandbox } from "../review-accounts/backend/review-sandbox.service";
import { CheckoutStatusService } from "./backend/checkout/checkout-status.service";
import { containerPaymentChannel } from "./container-payment-channel";
import { paymentStatusServices } from "./payment-status-runtime";

/**
 * The checkout status service in the API process. Provider settings are read
 * when the layer is built. Only a Nexi lookup needs its credentials. Importing
 * this builds nothing. The seating map gate reads the standalone feature
 * flags.
 */
export const ContainerCheckoutStatus = Layer.unwrap(
  Effect.map(
    paymentStatusServices({
      channel: containerPaymentChannel,
      seatingMap: SeatingMapReleaseGate.Live.pipe(
        Layer.provide(StandaloneFeatureFlagSourcesLayer)
      ),
    }),
    ({ timeout, layer }) =>
      CheckoutStatusService.withVerificationTimeout(timeout).pipe(
        Layer.provide(ReviewSandbox.Default),
        Layer.provideMerge(layer)
      )
  )
);

export type ContainerCheckoutStatusError = Layer.Error<
  typeof ContainerCheckoutStatus
>;
export type ContainerCheckoutStatusRequirements = Layer.Services<
  typeof ContainerCheckoutStatus
>;
