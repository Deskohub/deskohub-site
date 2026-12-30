import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import {
  type ReservationInviteeEmailReservation,
  reservationInviteeEmailDetails,
  reservationInviteeEmailReason,
} from "./_components/reservation-invitee-email-details";
import {
  WorkspaceEmailBody,
  WorkspaceEmailHeading,
  WorkspaceEmailNote,
} from "./_components/workspace-email-content";
import { WorkspaceEmailDetails } from "./_components/workspace-email-details";
import { WorkspaceEmailLayout } from "./_components/workspace-email-layout";
import { setLazyPreviewProps } from "./_fixtures/lazy-preview-props";
import { createReservationInviteeCancellationPreviewProps } from "./_fixtures/reservation-invitee-preview-props";

export type ReservationInviteeCancellationEmailProps = {
  readonly locale: Locale;
  readonly reservation: ReservationInviteeEmailReservation;
};

/** The subject, which the inbox also previews and the heading repeats. */
export const reservationInviteeCancellationEmailSubject = ({
  locale,
  reservation,
}: ReservationInviteeCancellationEmailProps) =>
  (reservation.teamTable
    ? m.tableInviteeCancellationSubject
    : m.officeInviteeCancellationSubject)(
    { booker: reservation.bookedBy },
    { locale }
  );

/**
 * Tells an invited person that the reservation they were invited to was
 * cancelled. The lock can't cancel a PIN, so it never says the PIN stopped
 * working. Payment and refunds are the booker's, so it never mentions them.
 */
export function ReservationInviteeCancellationEmail(
  props: ReservationInviteeCancellationEmailProps
) {
  const { locale, reservation } = props;
  const subject = reservationInviteeCancellationEmailSubject(props);

  return (
    <WorkspaceEmailLayout locale={locale} preview={subject}>
      <WorkspaceEmailHeading>{subject}</WorkspaceEmailHeading>
      <WorkspaceEmailBody>
        {m.officeInviteeCancellationBody({}, { locale })}
      </WorkspaceEmailBody>
      <WorkspaceEmailDetails
        details={reservationInviteeEmailDetails(reservation, locale)}
      />
      <WorkspaceEmailNote>
        {reservationInviteeEmailReason(reservation, locale)}
      </WorkspaceEmailNote>
    </WorkspaceEmailLayout>
  );
}

setLazyPreviewProps(
  ReservationInviteeCancellationEmail,
  createReservationInviteeCancellationPreviewProps
);

export default ReservationInviteeCancellationEmail;
