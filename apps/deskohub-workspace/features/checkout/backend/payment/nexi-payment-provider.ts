import { nexiCurrencyOverride } from "@deskohub/workspace-backend/features/checkout/backend/payment/nexi-currency";
import { makeNexiPaymentProvider as makeProvider } from "@deskohub/workspace-backend/features/checkout/backend/payment/nexi-payment-provider";
import { Effect } from "effect";

export const makeNexiPaymentProvider = Effect.flatMap(
  nexiCurrencyOverride,
  makeProvider
);
