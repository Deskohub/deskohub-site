import { makeCheckoutCallbackUrls } from "@deskohub/workspace-backend/features/checkout/backend/payment/checkout-callback-urls";
import type { Locale } from "@/features/i18n";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import type { CheckoutStatusReturnOutcome } from "./checkout-status.service";
import { readVercelPreviewProtectionBypassSecret } from "./vercel-preview-protection-bypass";

export const getReservationStatusPath = (input: {
  readonly locale: Locale | string;
  readonly orderId: WorkspaceReservationId;
  readonly outcome?: CheckoutStatusReturnOutcome;
  readonly setBypassCookie?: boolean;
}) =>
  makeCheckoutCallbackUrls({
    origin: "https://deskohub.local",
    bypassSecret: readVercelPreviewProtectionBypassSecret(),
  }).reservationStatusPath(input);
