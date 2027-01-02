import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { formatReservationDisplayDateTime } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { formatPlainDate } from "@deskohub/workspace-domain/shared/utils/date-time-format";
import type { PlainDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import { WorkspaceEmailContactNote } from "./_components/workspace-email-contact-note";
import {
  WorkspaceEmailBody,
  WorkspaceEmailHeading,
} from "./_components/workspace-email-content";
import { WorkspaceEmailDetails } from "./_components/workspace-email-details";
import { WorkspaceEmailLayout } from "./_components/workspace-email-layout";
import type { WorkspaceEmailDetail } from "./workspace-email-detail";

export type UnlimitedAutoRenewalCancellationEmailProps = {
  readonly locale: Locale;
  readonly orderId: OrderId;
  readonly cancelledAt: Temporal.Instant;
  /** The inclusive final day of paid access for the current period. */
  readonly lastPaidDay: PlainDate;
  /** The charge for the next period had begun, so its result still counts. */
  readonly chargeUnderWay: boolean;
};

export const unlimitedAutoRenewalCancellationEmailSubject = ({
  locale,
}: Pick<UnlimitedAutoRenewalCancellationEmailProps, "locale">) =>
  m.unlimitedAutoRenewalCancelledEmailSubject({}, { locale });

export const unlimitedAutoRenewalCancellationDetails = ({
  locale,
  orderId,
  cancelledAt,
  lastPaidDay,
}: UnlimitedAutoRenewalCancellationEmailProps): readonly WorkspaceEmailDetail[] => [
  {
    label: m.checkoutStatusOrderIdLabel({}, { locale }),
    value: orderId,
  },
  {
    label: m.unlimitedAutoRenewalCancelledAtLabel({}, { locale }),
    value: m.withdrawalEmailPragueTime(
      { time: formatReservationDisplayDateTime(cancelledAt, locale) },
      { locale }
    ),
  },
  {
    label: m.unlimitedAutoRenewalCancelledLastDayLabel({}, { locale }),
    value: formatPlainDate({
      date: Temporal.PlainDate.from(lastPaidDay),
      locale,
    }),
  },
];

/**
 * Confirms that automatic renewal of an Unlimited membership has been stopped,
 * recording the Europe/Prague cancellation timestamp, order reference, and
 * final day of paid access.
 */
export function UnlimitedAutoRenewalCancellationEmail(
  props: UnlimitedAutoRenewalCancellationEmailProps
) {
  const { locale, chargeUnderWay } = props;
  const body = chargeUnderWay
    ? m.unlimitedAutoRenewalCancelledUnderWayEmailBody
    : m.unlimitedAutoRenewalCancelledEmailBody;
  const subject = unlimitedAutoRenewalCancellationEmailSubject(props);

  return (
    <WorkspaceEmailLayout locale={locale} preview={subject}>
      <WorkspaceEmailHeading>{subject}</WorkspaceEmailHeading>
      <WorkspaceEmailBody>{body({}, { locale })}</WorkspaceEmailBody>
      <WorkspaceEmailDetails
        details={unlimitedAutoRenewalCancellationDetails(props)}
        wrapWords
      />
      <WorkspaceEmailContactNote locale={locale} />
    </WorkspaceEmailLayout>
  );
}

export default UnlimitedAutoRenewalCancellationEmail;
