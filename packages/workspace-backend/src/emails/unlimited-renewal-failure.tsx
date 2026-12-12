import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import {
  formatMoney,
  type Money,
} from "@deskohub/workspace-domain/shared/money/money";
import { formatPlainDate } from "@deskohub/workspace-domain/shared/utils/date-time-format";
import type { PlainDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Link, Section } from "react-email";
import {
  WorkspaceEmailBody,
  WorkspaceEmailHeading,
} from "./_components/workspace-email-content";
import { WorkspaceEmailDetails } from "./_components/workspace-email-details";
import { WorkspaceEmailLayout } from "./_components/workspace-email-layout";
import type { WorkspaceEmailDetail } from "./workspace-email-detail";

export type UnlimitedRenewalFailureEmailProps = {
  readonly locale: Locale;
  readonly orderId: OrderId;
  readonly renewalOn: PlainDate;
  readonly amount: Money;
  readonly checkoutUrl: string;
};

export const unlimitedRenewalFailureEmailSubject = ({
  locale,
}: Pick<UnlimitedRenewalFailureEmailProps, "locale">) =>
  m.unlimitedRenewalPaymentFailedEmailSubject({}, { locale });

export const unlimitedRenewalFailureDetails = ({
  locale,
  renewalOn,
  amount,
}: Pick<
  UnlimitedRenewalFailureEmailProps,
  "locale" | "renewalOn" | "amount"
>): readonly WorkspaceEmailDetail[] => {
  const options = { locale };
  return [
    {
      label: m.unlimitedRenewalPaymentFailedDateLabel({}, options),
      value: formatPlainDate({
        date: Temporal.PlainDate.from(renewalOn),
        locale,
      }),
    },
    {
      label: m.unlimitedRenewalPaymentFailedAmountLabel({}, options),
      value: formatMoney(amount, locale),
    },
  ];
};

/** A transactional notice for a renewal Nexi definitively declined or cancelled. */
export function UnlimitedRenewalFailureEmail(
  props: UnlimitedRenewalFailureEmailProps
) {
  const { locale, checkoutUrl } = props;
  const subject = unlimitedRenewalFailureEmailSubject(props);

  return (
    <WorkspaceEmailLayout locale={locale} preview={subject}>
      <WorkspaceEmailHeading>{subject}</WorkspaceEmailHeading>
      <WorkspaceEmailBody>
        {m.unlimitedRenewalPaymentFailedEmailBody({}, { locale })}
      </WorkspaceEmailBody>
      <WorkspaceEmailDetails details={unlimitedRenewalFailureDetails(props)} />
      <Section className="mt-6 text-center">
        <Link
          className="inline-block rounded-full px-7 py-3 text-[14px] font-bold leading-[20px] text-white no-underline"
          href={checkoutUrl}
          style={{ backgroundColor: "#b83b06", color: "#ffffff" }}
        >
          {m.unlimitedRenewalPaymentFailedCheckoutLink({}, { locale })}
        </Link>
      </Section>
    </WorkspaceEmailLayout>
  );
}

export default UnlimitedRenewalFailureEmail;
