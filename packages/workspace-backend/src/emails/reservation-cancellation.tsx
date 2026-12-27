import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import { formatPlainDate } from "@deskohub/workspace-domain/shared/utils/date-time-format";
import {
  type ReservationEmailReservation,
  reservationEmailDetails,
} from "./_components/reservation-email-details";
import {
  WorkspaceEmailBody,
  WorkspaceEmailHeading,
} from "./_components/workspace-email-content";
import { WorkspaceEmailDetails } from "./_components/workspace-email-details";
import { WorkspaceEmailLayout } from "./_components/workspace-email-layout";
import { setLazyPreviewProps } from "./_fixtures/lazy-preview-props";
import { createReservationCancellationPreviewProps } from "./_fixtures/preview-props";

export type ReservationCancellationEmailProps = {
  readonly locale: Locale;
  readonly reservation: ReservationEmailReservation;
  /**
   * The last day the customer can use the Entry pack entry this cancellation
   * gave back. Absent when it gave none back that can still be used.
   */
  readonly entryLastDay?: Temporal.PlainDate;
};

/** The subject, which the inbox also previews. */
export const reservationCancellationEmailSubject = ({
  locale,
}: Pick<ReservationCancellationEmailProps, "locale">) =>
  m.reservationCancellationEmailSubject({}, { locale });

/** Tells the customer which reservation was cancelled. */
export function ReservationCancellationEmail(
  props: ReservationCancellationEmailProps
) {
  const { locale, reservation, entryLastDay } = props;

  return (
    <WorkspaceEmailLayout
      locale={locale}
      preview={reservationCancellationEmailSubject(props)}
    >
      <WorkspaceEmailHeading>
        {m.reservationCancellationEmailHeading({}, { locale })}
      </WorkspaceEmailHeading>
      <WorkspaceEmailBody>
        {m.reservationCancellationEmailBody({}, { locale })}
      </WorkspaceEmailBody>
      {entryLastDay && (
        <WorkspaceEmailBody>
          {m.reservationCancellationEmailEntryReturned(
            { date: formatPlainDate({ date: entryLastDay, locale }) },
            { locale }
          )}
        </WorkspaceEmailBody>
      )}
      <WorkspaceEmailDetails
        details={reservationEmailDetails(reservation, locale)}
      />
    </WorkspaceEmailLayout>
  );
}

setLazyPreviewProps(
  ReservationCancellationEmail,
  createReservationCancellationPreviewProps
);

export default ReservationCancellationEmail;
