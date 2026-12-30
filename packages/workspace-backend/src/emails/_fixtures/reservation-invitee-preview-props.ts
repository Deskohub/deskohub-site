import type { ReservationInvitationEmailProps } from "../reservation-invitation";
import type { ReservationInviteeCancellationEmailProps } from "../reservation-invitee-cancellation";
import type { ReservationInviteeRestorationEmailProps } from "../reservation-invitee-restoration";

const createPreviewReservation = () => ({
  reservedFrom: Temporal.Instant.from("2026-11-17T23:00:00Z"),
  reservedUntil: Temporal.Instant.from("2026-11-18T23:00:00Z"),
  bookedBy: "Alex Sample",
});

export const createReservationInvitationPreviewProps = () =>
  ({
    locale: "en-US",
    reservation: createPreviewReservation(),
    invitationUrl:
      "https://workspace.deskohub.cz/en-US/reservation/access/preview?invitationToken=preview",
  }) satisfies ReservationInvitationEmailProps;

export const createReservationInviteeCancellationPreviewProps = () =>
  ({
    locale: "en-US",
    reservation: createPreviewReservation(),
  }) satisfies ReservationInviteeCancellationEmailProps;

export const createReservationInviteeRestorationPreviewProps = () =>
  ({
    locale: "en-US",
    reservation: createPreviewReservation(),
    invitationUrl: createReservationInvitationPreviewProps().invitationUrl,
    accessReissued: true,
  }) satisfies ReservationInviteeRestorationEmailProps;
