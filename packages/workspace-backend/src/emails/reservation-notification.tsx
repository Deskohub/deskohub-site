import * as m from "@deskohub/i18n/paraglide/messages";
import { getReservationProductTitle } from "@deskohub/workspace-domain/features/checkout/product-catalog.i18n";
import { getBookedCoworkStay } from "@deskohub/workspace-domain/features/reservation/cowork-stay";
import {
  getTouchedWorkspaceDateBounds,
  getWorkspaceDate,
} from "@deskohub/workspace-domain/features/reservation/reservation-date";
import {
  formatMoney,
  type Money,
} from "@deskohub/workspace-domain/shared/money/money";
import { staffLocale } from "@deskohub/workspace-domain/shared/staff-locale";
import {
  formatPlainDate,
  formatPlainDateRange,
} from "@deskohub/workspace-domain/shared/utils/date-time-format";
import { Match } from "effect";
import { Link, Section } from "react-email";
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
import { createReservationNotificationPreviewProps } from "./_fixtures/preview-props";
import type { WorkspaceEmailDetail } from "./workspace-email-detail";

export type ReservationNotificationEmailProps = {
  readonly reservation: ReservationEmailReservation;
  /** The customer as staff contact them. */
  readonly customer: {
    readonly name: string;
    readonly email?: string;
    readonly phone?: string | null;
  };
  /** The paid amount shown to staff in the details table. */
  readonly price?: Money;
  /** Direct link to open this reservation in administration. */
  readonly adminUrl?: string;
};

const formatConciseDateRange = (interval: {
  readonly startsAt: Temporal.Instant;
  readonly endsAt: Temporal.Instant;
}) => {
  const { first, last } = getTouchedWorkspaceDateBounds(interval);
  return Temporal.PlainDate.compare(first, last) === 0
    ? formatPlainDate({ date: first, locale: staffLocale, dateStyle: "medium" })
    : formatPlainDateRange({
        start: first,
        end: last,
        locale: staffLocale,
        dateStyle: "medium",
      });
};

const reservationNotificationDateLabel = (
  reservation: Pick<
    ReservationEmailReservation,
    "reservationDetails" | "reservedFrom" | "reservedUntil"
  >
) => {
  const interval = {
    startsAt: reservation.reservedFrom,
    endsAt: reservation.reservedUntil,
  };
  return Match.value(reservation.reservationDetails).pipe(
    Match.discriminatorsExhaustive("kind")({
      cowork: (details) =>
        getBookedCoworkStay({ tier: details.entryTier, interval }) ===
        "overnight"
          ? formatConciseDateRange(interval)
          : formatPlainDate({
              date: getWorkspaceDate(reservation.reservedFrom),
              locale: staffLocale,
              dateStyle: "medium",
            }),
      "meeting-room": () =>
        formatPlainDate({
          date: getWorkspaceDate(reservation.reservedFrom),
          locale: staffLocale,
          dateStyle: "medium",
        }),
      office: () => formatConciseDateRange(interval),
      table: () => formatConciseDateRange(interval),
    })
  );
};

/**
 * The subject without the test tag, which the inbox previews; the delivered
 * subject carries the tag outside production. Keeps customer personal data
 * out of the subject line and inbox previews.
 */
export const reservationNotificationEmailSubject = ({
  reservation,
}: Pick<ReservationNotificationEmailProps, "reservation">) =>
  m.checkoutEmailInternalPaidReservationSubject(
    {
      product: getReservationProductTitle(
        reservation.reservationDetails,
        staffLocale
      ),
      date: reservationNotificationDateLabel(reservation),
    },
    { locale: staffLocale }
  );

/** Staff notification of a paid reservation, in the staff locale. */
export function ReservationNotificationEmail(
  props: ReservationNotificationEmailProps
) {
  const { reservation, customer, price, adminUrl } = props;
  const details: WorkspaceEmailDetail[] = [
    {
      label: m.reservationEmailNameLabel({}, { locale: staffLocale }),
      value: customer.name,
    },
    ...(customer.email
      ? [
          {
            label: m.reservationEmailEmailLabel({}, { locale: staffLocale }),
            value: customer.email,
          },
        ]
      : []),
    ...(customer.phone?.trim()
      ? [
          {
            label: m.reservationEmailPhoneLabel({}, { locale: staffLocale }),
            value: customer.phone,
          },
        ]
      : []),
    ...reservationEmailDetails(reservation, staffLocale),
    {
      label: m.withdrawalPaidAmount({}, { locale: staffLocale }),
      value: price
        ? formatMoney(price, staffLocale)
        : m.checkoutEmailInternalPaidAmountUnavailable(
            {},
            { locale: staffLocale }
          ),
    },
  ];

  return (
    <WorkspaceEmailLayout
      locale={staffLocale}
      preview={reservationNotificationEmailSubject(props)}
    >
      <WorkspaceEmailHeading>
        {m.checkoutEmailInternalPaidReservationHeading(
          {},
          { locale: staffLocale }
        )}
      </WorkspaceEmailHeading>
      <WorkspaceEmailBody>
        {m.checkoutEmailInternalPaidReservationBody(
          {},
          { locale: staffLocale }
        )}
      </WorkspaceEmailBody>
      {adminUrl && (
        <Section className="mt-5">
          <Link
            className="inline-block rounded-full bg-navy px-6 py-3 text-[14px] font-bold leading-[20px] text-white no-underline"
            href={adminUrl}
            style={{ backgroundColor: "#00024f", color: "#ffffff" }}
          >
            {m.withdrawalNoticeOpenAdmin({}, { locale: staffLocale })}
          </Link>
        </Section>
      )}
      <WorkspaceEmailDetails details={details} />
    </WorkspaceEmailLayout>
  );
}

setLazyPreviewProps(
  ReservationNotificationEmail,
  createReservationNotificationPreviewProps
);

export default ReservationNotificationEmail;
