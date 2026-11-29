import { makeNexiPaymentProvider as makeProvider } from "@deskohub/workspace-backend/features/checkout/backend/payment/nexi-payment-provider";
import { Effect } from "effect";
import { getNexiCurrencyOverride } from "./nexi-currency";

export const makeNexiPaymentProvider = Effect.suspend(() =>
  makeProvider(getNexiCurrencyOverride())
);
