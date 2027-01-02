import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import {
  formatMoney,
  type Money,
} from "@deskohub/workspace-domain/shared/money/money";
import { formatPlainDate } from "@deskohub/workspace-domain/shared/utils/date-time-format";
import { Match } from "effect";
import { Link, Section } from "react-email";
import {
  type ReservationEmailReservation,
  reservationEmailDetails,
} from "./_components/reservation-email-details";
import { WorkspaceEmailContactNote } from "./_components/workspace-email-contact-note";
import {
  WorkspaceEmailBody,
  WorkspaceEmailHeading,
} from "./_components/workspace-email-content";
import { WorkspaceEmailDetails } from "./_components/workspace-email-details";
import { WorkspaceEmailLayout } from "./_components/workspace-email-layout";
import { setLazyPreviewProps } from "./_fixtures/lazy-preview-props";
import { createReservationCancellationPreviewProps } from "./_fixtures/preview-props";

/**
 * The payment refund state known when the cancellation email is sent.
 * Never promises a refund that has not been recorded, and never states a date.
 */
export type ReservationCancellationRefund =
  | { readonly kind: "full" }
  | { readonly kind: "partial"; readonly amount: Money }
  | { readonly kind: "none" }
  | { readonly kind: "follow-up" };

export type ReservationCancellationEmailProps = {
  readonly locale: Locale;
  readonly reservation: ReservationEmailReservation;
  /**
   * The last day the customer can use the Entry pack entry this cancellation
   * gave back. Absent when it gave none back that can still be used.
   */
  readonly entryLastDay?: Temporal.PlainDate;
  /** The refund outcome known at send time; defaults to follow-up when omitted. */
  readonly refund?: ReservationCancellationRefund;
  /** Link to the reservation status page. */
  readonly statusUrl?: string;
};

const cancellationRefundCopy = (
  refund: ReservationCancellationRefund,
  locale: Locale
) =>
  Match.value(refund).pipe(
    Match.discriminatorsExhaustive("kind")({
      full: () => m.reservationCancellationEmailRefundFull({}, { locale }),
      partial: ({ amount }) =>
        m.reservationCancellationEmailRefundPartial(
          { amount: formatMoney(amount, locale) },
          { locale }
        ),
      none: () => m.reservationCancellationEmailRefundNone({}, { locale }),
      "follow-up": () =>
        m.reservationCancellationEmailRefundFollowUp({}, { locale }),
    })
  );

/** The subject, which the inbox also previews. */
export const reservationCancellationEmailSubject = ({
  locale,
}: Pick<ReservationCancellationEmailProps, "locale">) =>
  m.reservationCancellationEmailSubject({}, { locale });

/** Tells the customer which reservation was cancelled and what is known about payment. */
export function ReservationCancellationEmail(
  props: ReservationCancellationEmailProps
) {
  const {
    locale,
    reservation,
    entryLastDay,
    refund = { kind: "follow-up" },
    statusUrl,
  } = props;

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
      <WorkspaceEmailBody>
        {cancellationRefundCopy(refund, locale)}
      </WorkspaceEmailBody>
      {entryLastDay && (
        <WorkspaceEmailBody>
          {m.reservationCancellationEmailEntryReturned(
            { date: formatPlainDate({ date: entryLastDay, locale }) },
            { locale }
          )}
        </WorkspaceEmailBody>
      )}
      {statusUrl && (
        <Section className="mt-6 text-center">
          <Link
            className="inline-block rounded-full bg-navy px-7 py-3 text-[14px] font-bold leading-[20px] text-white no-underline"
            href={statusUrl}
            style={{ backgroundColor: "#00024f", color: "#ffffff" }}
          >
            {m.reservationView({}, { locale })}
          </Link>
        </Section>
      )}
      <WorkspaceEmailDetails
        details={reservationEmailDetails(reservation, locale)}
      />
      <WorkspaceEmailContactNote locale={locale} />
    </WorkspaceEmailLayout>
  );
}

setLazyPreviewProps(
  ReservationCancellationEmail,
  createReservationCancellationPreviewProps
);

export default ReservationCancellationEmail;
