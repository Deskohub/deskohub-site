import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { makeCheckoutCallbackUrls } from "../payment/checkout-callback-urls";
import type { CheckoutStatusReturnOutcome } from "./reservation-checkout-status.service";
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
