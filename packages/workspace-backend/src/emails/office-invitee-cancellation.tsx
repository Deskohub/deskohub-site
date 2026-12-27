import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import {
  type OfficeInviteeEmailReservation,
  officeInviteeEmailDetails,
  officeInviteeEmailReason,
} from "./_components/office-invitee-email-details";
import {
  WorkspaceEmailBody,
  WorkspaceEmailHeading,
  WorkspaceEmailNote,
} from "./_components/workspace-email-content";
import { WorkspaceEmailDetails } from "./_components/workspace-email-details";
import { WorkspaceEmailLayout } from "./_components/workspace-email-layout";
import { setLazyPreviewProps } from "./_fixtures/lazy-preview-props";
import { createOfficeInviteeCancellationPreviewProps } from "./_fixtures/office-invitee-preview-props";

export type OfficeInviteeCancellationEmailProps = {
  readonly locale: Locale;
  readonly reservation: OfficeInviteeEmailReservation;
};

/** The subject, which the inbox also previews and the heading repeats. */
export const officeInviteeCancellationEmailSubject = ({
  locale,
  reservation,
}: OfficeInviteeCancellationEmailProps) =>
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
export function OfficeInviteeCancellationEmail(
  props: OfficeInviteeCancellationEmailProps
) {
  const { locale, reservation } = props;
  const subject = officeInviteeCancellationEmailSubject(props);

  return (
    <WorkspaceEmailLayout locale={locale} preview={subject}>
      <WorkspaceEmailHeading>{subject}</WorkspaceEmailHeading>
      <WorkspaceEmailBody>
        {m.officeInviteeCancellationBody({}, { locale })}
      </WorkspaceEmailBody>
      <WorkspaceEmailDetails
        details={officeInviteeEmailDetails(reservation, locale)}
      />
      <WorkspaceEmailNote>
        {officeInviteeEmailReason(reservation, locale)}
      </WorkspaceEmailNote>
    </WorkspaceEmailLayout>
  );
}

setLazyPreviewProps(
  OfficeInviteeCancellationEmail,
  createOfficeInviteeCancellationPreviewProps
);

export default OfficeInviteeCancellationEmail;
