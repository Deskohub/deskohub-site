import {
  authorizeMockPaymentSession as authorize,
  decideMockPaymentSession as decide,
  type MockPaymentCapability,
  makeMockPaymentProvider as make,
} from "@deskohub/workspace-backend/features/checkout/backend/payment/mock-payment-provider";
import { isMockPaymentPreview } from "./payment-provider-selection";

export {
  isMockPaymentCapability,
  type MockPaymentCapability,
  mockHostedPaymentPath,
} from "@deskohub/workspace-backend/features/checkout/backend/payment/mock-payment-provider";

export const authorizeMockPaymentSession = (
  capability: MockPaymentCapability
) => authorize(isMockPaymentPreview, capability);

export const makeMockPaymentProvider = make(isMockPaymentPreview);

export const decideMockPaymentSession = (
  capability: MockPaymentCapability,
  decision: Parameters<typeof decide>[2]
) => decide(isMockPaymentPreview, capability, decision);
