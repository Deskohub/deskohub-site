import { getCheckoutSubmitDeadline } from "@deskohub/workspace-backend/features/checkout/backend/checkout/checkout-submit-deadline";
import { env } from "@/env";

export const checkoutSubmitDeadline = getCheckoutSubmitDeadline(
  env.VERCEL_ENV,
  env.DOTYPOS_API_TIMEOUT
);
