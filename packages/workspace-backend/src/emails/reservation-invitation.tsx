import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { temporalInstantToDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  ReservationEmailActionPanel,
  ReservationEmailLocationPanel,
  showPinAction,
} from "./_components/reservation-email-sections";
import {
  type ReservationInviteeEmailReservation,
  reservationInviteeEmailDetails,
  reservationInviteeEmailReason,
} from "./_components/reservation-invitee-email-details";
import {
  WorkspaceEmailHeading,
  WorkspaceEmailNote,
} from "./_components/workspace-email-content";
import { WorkspaceEmailDetails } from "./_components/workspace-email-details";
import { WorkspaceEmailLayout } from "./_components/workspace-email-layout";
import { setLazyPreviewProps } from "./_fixtures/lazy-preview-props";
import { createReservationInvitationPreviewProps } from "./_fixtures/reservation-invitee-preview-props";

export type ReservationInvitationEmailProps = {
  readonly locale: Locale;
  readonly reservation: ReservationInviteeEmailReservation;
  /** The invited person's own link to the access page. */
  readonly invitationUrl: string;
};

/** The subject, which the inbox also previews. */
export const reservationInvitationEmailSubject = ({
  locale,
  reservation,
}: Pick<ReservationInvitationEmailProps, "locale" | "reservation">) =>
  (reservation.teamTable
    ? m.tableInvitationSubject
    : m.officeInvitationSubject)({ booker: reservation.bookedBy }, { locale });

/**
 * Invites a person a booker added to a reservation: what, when, who
 * booked it, and their personal link to the door code. It carries neither
 * the code nor how many people are coming.
 */
export function ReservationInvitationEmail(
  props: ReservationInvitationEmailProps
) {
  const { locale, reservation, invitationUrl } = props;
  const date = new Intl.DateTimeFormat(locale, {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: workspaceSiteConstants.location.timeZone,
  }).format(temporalInstantToDate(reservation.reservedFrom));

  return (
    <WorkspaceEmailLayout
      locale={locale}
      preview={reservationInvitationEmailSubject(props)}
    >
      <WorkspaceEmailHeading>
        {(reservation.teamTable
          ? m.tableInvitationHeading
          : m.officeInvitationHeading)(
          { booker: reservation.bookedBy, date },
          { locale }
        )}
      </WorkspaceEmailHeading>
      <ReservationEmailActionPanel
        action={showPinAction(invitationUrl, locale)}
        locale={locale}
      />
      <ReservationEmailLocationPanel locale={locale} />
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
  ReservationInvitationEmail,
  createReservationInvitationPreviewProps
);

export default ReservationInvitationEmail;
