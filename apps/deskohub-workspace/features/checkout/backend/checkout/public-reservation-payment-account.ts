import "server-only";

import { makePublicReservationPaymentAccount } from "@deskohub/workspace-backend/features/checkout/backend/checkout/public-reservation-payment-window";
import { configuredPaymentProvider } from "../payment/payment-provider-selection";

export const getPublicReservationPaymentAccount =
  makePublicReservationPaymentAccount(
    () => configuredPaymentProvider() === "mock"
  );
