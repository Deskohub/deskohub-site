import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import {
  ReservationEmailActionPanel,
  showPinAction,
} from "./_components/reservation-email-sections";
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
import { createReservationInviteeRestorationPreviewProps } from "./_fixtures/reservation-invitee-preview-props";

export type ReservationInviteeRestorationEmailProps = {
  readonly locale: Locale;
  readonly reservation: ReservationInviteeEmailReservation;
  /**
   * The invited person's own link while the restored booking has time left.
   */
  readonly invitationUrl?: string;
  readonly accessReissued?: boolean;
};

/** The subject, which the inbox also previews. */
export const reservationInviteeRestorationEmailSubject = ({
  locale,
  reservation,
}: Pick<ReservationInviteeRestorationEmailProps, "locale" | "reservation">) =>
  (reservation.teamTable
    ? m.tableInviteeRestorationSubject
    : m.officeInviteeRestorationSubject)(
    { booker: reservation.bookedBy },
    { locale }
  );

/**
 * Tells an invited person that the cancelled reservation they were invited to is
 * valid again, with their personal access page when the booking has time left.
 */
export function ReservationInviteeRestorationEmail(
  props: ReservationInviteeRestorationEmailProps
) {
  const { locale, reservation, invitationUrl, accessReissued } = props;

  return (
    <WorkspaceEmailLayout
      locale={locale}
      preview={reservationInviteeRestorationEmailSubject(props)}
    >
      <WorkspaceEmailHeading>
        {(reservation.teamTable
          ? m.tableInviteeRestorationHeading
          : m.officeInviteeRestorationHeading)(
          { booker: reservation.bookedBy },
          { locale }
        )}
      </WorkspaceEmailHeading>
      <WorkspaceEmailBody>
        {m.officeInviteeRestorationBody({}, { locale })}
      </WorkspaceEmailBody>
      {accessReissued && (
        <WorkspaceEmailBody>
          {m.officeInviteeRestorationNewAccessCode({}, { locale })}
        </WorkspaceEmailBody>
      )}
      {invitationUrl && (
        <ReservationEmailActionPanel
          action={showPinAction(invitationUrl, locale)}
          locale={locale}
        />
      )}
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
  ReservationInviteeRestorationEmail,
  createReservationInviteeRestorationPreviewProps
);

export default ReservationInviteeRestorationEmail;
