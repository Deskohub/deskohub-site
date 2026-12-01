import {
  authorizeMockPaymentSession as authorize,
  decideMockPaymentSession as decide,
  type MockPaymentCapability,
  makeMockPaymentProvider as make,
} from "@deskohub/workspace-backend/features/checkout/backend/payment/mock-payment-provider";
import { Effect } from "effect";
import { paymentProviderSettings } from "./payment-provider-selection";

export {
  isMockPaymentCapability,
  type MockPaymentCapability,
  mockHostedPaymentPath,
} from "@deskohub/workspace-backend/features/checkout/backend/payment/mock-payment-provider";

export const authorizeMockPaymentSession = (
  capability: MockPaymentCapability
) =>
  Effect.flatMap(paymentProviderSettings, ({ mockPreview }) =>
    authorize(() => mockPreview, capability)
  );

export const makeMockPaymentProvider = Effect.flatMap(
  paymentProviderSettings,
  ({ mockPreview }) => make(() => mockPreview)
);

export const decideMockPaymentSession = (
  capability: MockPaymentCapability,
  decision: Parameters<typeof decide>[2]
) =>
  Effect.flatMap(paymentProviderSettings, ({ mockPreview }) =>
    decide(() => mockPreview, capability, decision)
  );
