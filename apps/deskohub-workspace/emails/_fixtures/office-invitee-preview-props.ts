import "@/shared/polyfills/temporal";
import type { OfficeInvitationEmailProps } from "../office-invitation";
import type { OfficeInviteeCancellationEmailProps } from "../office-invitee-cancellation";
import type { OfficeInviteeRestorationEmailProps } from "../office-invitee-restoration";

const createPreviewReservation = () => ({
  reservedFrom: Temporal.Instant.from("2026-11-17T23:00:00Z"),
  reservedUntil: Temporal.Instant.from("2026-11-18T23:00:00Z"),
  bookedBy: "Alex Sample",
});

export const createOfficeInvitationPreviewProps = () =>
  ({
    locale: "en-US",
    reservation: createPreviewReservation(),
    invitationUrl:
      "https://workspace.deskohub.cz/en-US/reservation/access/preview?invitationToken=preview",
  }) satisfies OfficeInvitationEmailProps;

export const createOfficeInviteeCancellationPreviewProps = () =>
  ({
    locale: "en-US",
    reservation: createPreviewReservation(),
  }) satisfies OfficeInviteeCancellationEmailProps;

export const createOfficeInviteeRestorationPreviewProps = () =>
  ({
    locale: "en-US",
    reservation: createPreviewReservation(),
    invitationUrl: createOfficeInvitationPreviewProps().invitationUrl,
    accessReissued: true,
  }) satisfies OfficeInviteeRestorationEmailProps;
