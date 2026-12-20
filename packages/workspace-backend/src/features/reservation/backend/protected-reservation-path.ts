import type { Locale } from "@deskohub/i18n/paraglide/runtime";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { reservationAccessPath } from "@deskohub/workspace-domain/features/reservation/routes";
import { appendVercelPreviewProtectionBypass } from "@deskohub/workspace-domain/shared/deployment/vercel-preview-protection-bypass";
import {
  type ReservationAccessToken,
  type ReservationInvitationToken,
  reservationAccessTokenQueryParam,
  reservationInvitationTokenQueryParam,
} from "@deskohub/workspace-rpc";
import { Effect } from "effect";
import {
  readVercelPreviewProtectionBypassSecret,
  vercelPreviewProtectionBypassSecret,
} from "../../checkout/backend/checkout/vercel-preview-protection-bypass";

export type ProtectedReservationPathInput = {
  readonly locale: Locale | string;
  readonly orderId: WorkspaceReservationId;
  readonly accessToken: ReservationAccessToken;
  readonly setBypassCookie?: boolean;
};

export type ReservationInvitationPathInput = {
  readonly locale: Locale | string;
  readonly orderId: WorkspaceReservationId;
  readonly invitationToken: ReservationInvitationToken;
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

/**
 * A protected reservation path using the enclosing Effect's active deployment
 * configuration.
 */
export const resolveProtectedReservationPath = (
  reservationPath: string,
  input: ProtectedReservationPathInput
) =>
  resolveCapabilityPath(reservationPath, input, [
    reservationAccessTokenQueryParam,
    input.accessToken,
  ]);

/** An invited person's personal link to the reservation's access page. */
export const getReservationInvitationPath = (
  input: ReservationInvitationPathInput
) =>
  getCapabilityPath(reservationAccessPath, input, [
    reservationInvitationTokenQueryParam,
    input.invitationToken,
  ]);

/**
 * An invited person's personal link to the reservation's access page, using
 * the enclosing Effect's active deployment configuration.
 */
export const resolveReservationInvitationPath = (
  input: ReservationInvitationPathInput
) =>
  resolveCapabilityPath(reservationAccessPath, input, [
    reservationInvitationTokenQueryParam,
    input.invitationToken,
  ]);

type CapabilityPathInput = {
  readonly locale: Locale | string;
  readonly orderId: WorkspaceReservationId;
  readonly setBypassCookie?: boolean;
};

const buildCapabilityPath = (
  reservationPath: string,
  input: CapabilityPathInput,
  [param, token]: readonly [string, string],
  bypassSecret: string | undefined
) => {
  const url = new URL(
    `/${input.locale}${reservationPath}/${input.orderId}`,
    "https://deskohub.local"
  );
  url.searchParams.set(param, token);
  appendVercelPreviewProtectionBypass(url, bypassSecret, {
    setBypassCookie: input.setBypassCookie,
  });

  return `${url.pathname}${url.search}`;
};

const getCapabilityPath = (
  reservationPath: string,
  input: CapabilityPathInput,
  capability: readonly [string, string]
) =>
  buildCapabilityPath(
    reservationPath,
    input,
    capability,
    readVercelPreviewProtectionBypassSecret()
  );

const resolveCapabilityPath = (
  reservationPath: string,
  input: CapabilityPathInput,
  capability: readonly [string, string]
) =>
  Effect.map(vercelPreviewProtectionBypassSecret, (bypassSecret) =>
    buildCapabilityPath(reservationPath, input, capability, bypassSecret)
  );
