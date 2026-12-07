import type { Locale } from "@deskohub/i18n/paraglide/runtime";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { reservationAccessPath } from "@deskohub/workspace-domain/features/reservation/routes";
import {
  type ReservationAccessToken,
  type ReservationInvitationToken,
  reservationAccessTokenQueryParam,
  reservationInvitationTokenQueryParam,
} from "@deskohub/workspace-rpc";
import { appendVercelPreviewProtectionBypass } from "../../checkout/backend/checkout/vercel-preview-protection-bypass";

export type ProtectedReservationPathInput = {
  readonly locale: Locale | string;
  readonly orderId: WorkspaceReservationId;
  readonly accessToken: ReservationAccessToken;
  readonly setBypassCookie?: boolean;
};

export const getProtectedReservationPath = (
  reservationPath: string,
  input: ProtectedReservationPathInput
) =>
  getCapabilityPath(reservationPath, input, [
    reservationAccessTokenQueryParam,
    input.accessToken,
  ]);

/** An invited person's personal link to the reservation's access page. */
export const getReservationInvitationPath = (input: {
  readonly locale: Locale | string;
  readonly orderId: WorkspaceReservationId;
  readonly invitationToken: ReservationInvitationToken;
  readonly setBypassCookie?: boolean;
}) =>
  getCapabilityPath(reservationAccessPath, input, [
    reservationInvitationTokenQueryParam,
    input.invitationToken,
  ]);

const getCapabilityPath = (
  reservationPath: string,
  input: {
    readonly locale: Locale | string;
    readonly orderId: WorkspaceReservationId;
    readonly setBypassCookie?: boolean;
  },
  [param, token]: readonly [string, string]
) => {
  const url = new URL(
    `/${input.locale}${reservationPath}/${input.orderId}`,
    "https://deskohub.local"
  );
  url.searchParams.set(param, token);
  appendVercelPreviewProtectionBypass(url, {
    setBypassCookie: input.setBypassCookie,
  });

  return `${url.pathname}${url.search}`;
};
