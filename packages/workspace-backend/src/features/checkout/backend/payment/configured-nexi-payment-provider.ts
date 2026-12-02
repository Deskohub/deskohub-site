import { Effect } from "effect";
import { nexiCurrencyOverride } from "./nexi-currency";
import { makeNexiPaymentProvider as makeProvider } from "./nexi-payment-provider";

/** The Nexi provider in this deployment's configured currency. */
export const makeNexiPaymentProvider = Effect.flatMap(
  nexiCurrencyOverride,
  makeProvider
);
