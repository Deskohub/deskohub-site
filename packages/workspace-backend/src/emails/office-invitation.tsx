import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { temporalInstantToDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  type OfficeInviteeEmailReservation,
  officeInviteeEmailDetails,
  officeInviteeEmailReason,
} from "./_components/office-invitee-email-details";
import {
  ReservationEmailActionPanel,
  ReservationEmailLocationPanel,
} from "./_components/reservation-email-sections";
import {
  WorkspaceEmailHeading,
  WorkspaceEmailNote,
} from "./_components/workspace-email-content";
import { WorkspaceEmailDetails } from "./_components/workspace-email-details";
import { WorkspaceEmailLayout } from "./_components/workspace-email-layout";
import { setLazyPreviewProps } from "./_fixtures/lazy-preview-props";
import { createOfficeInvitationPreviewProps } from "./_fixtures/office-invitee-preview-props";

export type OfficeInvitationEmailProps = {
  readonly locale: Locale;
  readonly reservation: OfficeInviteeEmailReservation;
  /** The invited person's own link to the access page. */
  readonly invitationUrl: string;
};

/** The subject, which the inbox also previews. */
export const officeInvitationEmailSubject = ({
  locale,
  reservation,
}: Pick<OfficeInvitationEmailProps, "locale" | "reservation">) =>
  (reservation.teamTable
    ? m.tableInvitationSubject
    : m.officeInvitationSubject)({ booker: reservation.bookedBy }, { locale });

/**
 * Invites a person a booker added to a reservation: what, when, who
 * booked it, and their personal link to the door code. It carries neither
 * the code nor how many people are coming.
 */
export function OfficeInvitationEmail(props: OfficeInvitationEmailProps) {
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
      preview={officeInvitationEmailSubject(props)}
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
        action={{
          button: m.reservationShowPinCode({}, { locale }),
          url: invitationUrl,
        }}
        locale={locale}
      />
      <ReservationEmailLocationPanel locale={locale} />
      <WorkspaceEmailDetails
        details={officeInviteeEmailDetails(reservation, locale)}
      />
      <WorkspaceEmailNote>
        {officeInviteeEmailReason(reservation, locale)}
      </WorkspaceEmailNote>
    </WorkspaceEmailLayout>
  );
}

setLazyPreviewProps(OfficeInvitationEmail, createOfficeInvitationPreviewProps);

export default OfficeInvitationEmail;
