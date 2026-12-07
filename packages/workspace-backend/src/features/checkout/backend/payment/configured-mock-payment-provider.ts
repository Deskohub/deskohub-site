import { Effect } from "effect";
import {
  authorizeMockPaymentSession as authorize,
  decideMockPaymentSession as decide,
  type MockPaymentCapability,
  makeMockPaymentProvider as make,
} from "./mock-payment-provider";
import { paymentProviderSettings } from "./payment-provider-selection";

// The mock provider gated by this deployment's payment-provider settings.

const isMockPaymentPreview = Effect.map(
  paymentProviderSettings,
  ({ mockPreview }) => mockPreview
);

export const authorizeMockPaymentSession = (
  capability: MockPaymentCapability
) => authorize(isMockPaymentPreview, capability);

export const makeMockPaymentProvider = make(isMockPaymentPreview);

export const decideMockPaymentSession = (
  capability: MockPaymentCapability,
  decision: Parameters<typeof decide>[2]
) => decide(isMockPaymentPreview, capability, decision);
