import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Effect } from "effect";
import { makeCheckoutCallbackUrls } from "../payment/checkout-callback-urls";
import type { CheckoutStatusReturnOutcome } from "./reservation-checkout-status.service";
import {
  readVercelPreviewProtectionBypassSecret,
  vercelPreviewProtectionBypassSecret,
} from "./vercel-preview-protection-bypass";

export type ReservationStatusPathInput = {
  readonly locale: Locale | string;
  readonly orderId: WorkspaceReservationId;
  readonly outcome?: CheckoutStatusReturnOutcome;
  readonly setBypassCookie?: boolean;
};

const buildReservationStatusPath = (
  input: ReservationStatusPathInput,
  bypassSecret: string | undefined
) =>
  makeCheckoutCallbackUrls({
    origin: "https://deskohub.local",
    bypassSecret,
  }).reservationStatusPath(input);

export const getReservationStatusPath = (input: ReservationStatusPathInput) =>
  buildReservationStatusPath(input, readVercelPreviewProtectionBypassSecret());

/**
 * The reservation status path using the enclosing Effect's active deployment
 * configuration.
 */
export const resolveReservationStatusPath = (
  input: ReservationStatusPathInput
) =>
  Effect.map(vercelPreviewProtectionBypassSecret, (bypassSecret) =>
    buildReservationStatusPath(input, bypassSecret)
  );
