import "server-only";
import { env } from "@/env";
import type { PaymentProviderMode } from "./payment-provider";
import { allowsMockPaymentProvider } from "./payment-provider-environment";

export { selectCheckoutPaymentProvider } from "@deskohub/workspace-backend/features/checkout/backend/payment/payment-provider-selection";

export const isMockPaymentPreview = () => allowsMockPaymentProvider(env);

export const configuredPaymentProvider = (): PaymentProviderMode =>
  env.WORKSPACE_PAYMENT_PROVIDER ?? "nexi";

export const isMockPaymentEnabled = () =>
  isMockPaymentPreview() && configuredPaymentProvider() !== "nexi";
