import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { getUnlimitedAutoRenewalReminderPeriod } from "@deskohub/workspace-domain/features/passes/unlimited-auto-renewal-reminder";
import {
  formatMoney,
  type Money,
} from "@deskohub/workspace-domain/shared/money/money";
import {
  formatPlainDate,
  formatPlainDateRange,
} from "@deskohub/workspace-domain/shared/utils/date-time-format";
import type { PlainDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Link, Section } from "react-email";
import { WorkspaceEmailContactNote } from "./_components/workspace-email-contact-note";
import {
  WorkspaceEmailBody,
  WorkspaceEmailHeading,
} from "./_components/workspace-email-content";
import { WorkspaceEmailDetails } from "./_components/workspace-email-details";
import { WorkspaceEmailLayout } from "./_components/workspace-email-layout";
import type { WorkspaceEmailDetail } from "./workspace-email-detail";

export type UnlimitedAutoRenewalReminderEmailProps = {
  readonly locale: Locale;
  readonly orderId: OrderId;
  readonly renewalOn: PlainDate;
  readonly amount: Money;
  readonly managementUrl: string;
};

export const unlimitedAutoRenewalReminderEmailSubject = ({
  locale,
}: Pick<UnlimitedAutoRenewalReminderEmailProps, "locale">) =>
  m.unlimitedAutoRenewalReminderEmailSubject({}, { locale });

export const unlimitedAutoRenewalReminderDetails = ({
  locale,
  renewalOn,
  amount,
}: Pick<
  UnlimitedAutoRenewalReminderEmailProps,
  "locale" | "renewalOn" | "amount"
>): readonly WorkspaceEmailDetail[] => {
  const renewalDate = Temporal.PlainDate.from(renewalOn);
  const nextPeriod = getUnlimitedAutoRenewalReminderPeriod(renewalOn);
  return [
    {
      label: m.unlimitedAutoRenewalReminderChargeDateLabel({}, { locale }),
      value: formatPlainDate({ date: renewalDate, locale }),
    },
    {
      label: m.unlimitedAutoRenewalReminderAmountLabel({}, { locale }),
      value: formatMoney(amount, locale),
    },
    {
      label: m.unlimitedAutoRenewalReminderPeriodLabel({}, { locale }),
      value: formatPlainDateRange({
        start: nextPeriod.startsOn,
        end: nextPeriod.endsOn,
        locale,
      }),
    },
    {
      label: m.unlimitedAutoRenewalReminderCancellationDeadlineLabel(
        {},
        { locale }
      ),
      value: m.unlimitedAutoRenewalReminderCancellationDeadlineValue(
        { date: formatPlainDate({ date: renewalDate, locale }) },
        { locale }
      ),
    },
  ];
};

/** A transactional notice sent seven Prague calendar days before renewal. */
export function UnlimitedAutoRenewalReminderEmail(
  props: UnlimitedAutoRenewalReminderEmailProps
) {
  const { locale, managementUrl } = props;
  const subject = unlimitedAutoRenewalReminderEmailSubject(props);

  return (
    <WorkspaceEmailLayout locale={locale} preview={subject}>
      <WorkspaceEmailHeading>{subject}</WorkspaceEmailHeading>
      <WorkspaceEmailBody>
        {m.unlimitedAutoRenewalReminderEmailBody({}, { locale })}
      </WorkspaceEmailBody>
      <WorkspaceEmailDetails
        details={unlimitedAutoRenewalReminderDetails(props)}
        wrapWords
      />
      <Section className="mt-6 text-center">
        <Link
          className="inline-block rounded-full px-7 py-3 text-[14px] font-bold leading-[20px] text-white no-underline"
          href={managementUrl}
          style={{ backgroundColor: "#b83b06", color: "#ffffff" }}
        >
          {m.unlimitedAutoRenewalReminderManageLink({}, { locale })}
        </Link>
      </Section>
      <WorkspaceEmailContactNote locale={locale} />
    </WorkspaceEmailLayout>
  );
}

export default UnlimitedAutoRenewalReminderEmail;
