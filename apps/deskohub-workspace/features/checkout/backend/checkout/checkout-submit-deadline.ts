import { getCheckoutSubmitDeadline } from "@deskohub/workspace-backend/features/checkout/backend/checkout/checkout-submit-deadline";
import { backendEnv, env } from "@/env";

export const checkoutSubmitDeadline = getCheckoutSubmitDeadline(
  env.VERCEL_ENV,
  backendEnv.DOTYPOS_API_TIMEOUT
);
