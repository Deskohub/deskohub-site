import { CheckoutPaymentPageService } from "@deskohub/workspace-backend/features/checkout/backend/checkout/checkout-payment-page.service";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { ReservationAuthorizationService } from "@/features/reservation/backend/reservation-authorization.service";
import { livePaymentPageProviderStatus } from "./payment-page-provider-status";

export type {
  PaymentPageReopening,
  PaymentPageReopeningInput,
} from "@deskohub/workspace-backend/features/checkout/backend/checkout/checkout-payment-page.service";
export { CheckoutPaymentPageService };

export const checkoutPaymentPage = CheckoutPaymentPageService.withAuthorization(
  ReservationAuthorizationService.pipe(
    Effect.map(
      ({ authorize }) =>
        (input) =>
          authorize({ ...input, permission: "open-payment-page" })
    )
  )
);

export const checkoutPaymentPageWithAuthorization = <E, R>(
  authorization: Layer.Layer<ReservationAuthorizationService, E, R>
) =>
  checkoutPaymentPage.pipe(
    Layer.provide(
      Layer.mergeAll(
        authorization,
        CheckoutPaymentPageService.repositories,
        livePaymentPageProviderStatus
      )
    ),
    Layer.provide(WorkspaceDatabase.Default)
  );

export const liveCheckoutPaymentPage = checkoutPaymentPageWithAuthorization(
  ReservationAuthorizationService.Live
);
