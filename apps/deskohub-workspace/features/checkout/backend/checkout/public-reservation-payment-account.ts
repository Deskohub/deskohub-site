import "server-only";

import {
  makePublicReservationPaymentAccount,
  type PublicReservationPaymentAccount,
} from "@deskohub/workspace-backend/features/checkout/backend/checkout/public-reservation-payment-window";
import { Effect } from "effect";
import { paymentProviderSettings } from "../payment/payment-provider-selection";

export const getPublicReservationPaymentAccount: PublicReservationPaymentAccount =
  (accountKey) =>
    Effect.flatMap(paymentProviderSettings, ({ mode }) =>
      makePublicReservationPaymentAccount(() => mode === "mock")(accountKey)
    );
