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
import { WorkspaceEmailContactNote } from "./_components/workspace-email-contact-note";
import {
  WorkspaceEmailBody,
  WorkspaceEmailHeading,
} from "./_components/workspace-email-content";
import { WorkspaceEmailDetails } from "./_components/workspace-email-details";
import { WorkspaceEmailLayout } from "./_components/workspace-email-layout";
import type { WorkspaceEmailDetail } from "./workspace-email-detail";

/** What the customer is told happened to the renewal and to their money. */
export type UnlimitedRenewalFailureOutcome =
  | "payment-failed"
  | "not-charged"
  | "unconfirmed"
  | "refund";

export type UnlimitedRenewalFailureEmailProps = {
  readonly locale: Locale;
  readonly outcome: UnlimitedRenewalFailureOutcome;
  readonly orderId: OrderId;
  readonly renewalOn: PlainDate;
  readonly amount: Money;
  readonly checkoutUrl: string;
};

export const unlimitedRenewalFailureEmailSubject = ({
  locale,
  outcome,
}: Pick<UnlimitedRenewalFailureEmailProps, "locale" | "outcome">) =>
  outcomeCopy[outcome].subject({}, { locale });

const outcomeCopy = {
  "payment-failed": {
    subject: m.unlimitedRenewalPaymentFailedEmailSubject,
    body: m.unlimitedRenewalPaymentFailedEmailBody,
  },
  "not-charged": {
    subject: m.unlimitedRenewalNotRenewedEmailSubject,
    body: m.unlimitedRenewalNotRenewedEmailBody,
  },
  unconfirmed: {
    subject: m.unlimitedRenewalNotRenewedEmailSubject,
    body: m.unlimitedRenewalUnconfirmedEmailBody,
  },
  refund: {
    subject: m.unlimitedRenewalRefundedEmailSubject,
    body: m.unlimitedRenewalRefundedEmailBody,
  },
} satisfies Record<
  UnlimitedRenewalFailureOutcome,
  Record<"subject" | "body", typeof m.unlimitedRenewalPaymentFailedEmailBody>
>;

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

/** Tells the customer that a planned renewal didn't happen. */
export function UnlimitedRenewalFailureEmail(
  props: UnlimitedRenewalFailureEmailProps
) {
  const { locale, checkoutUrl, outcome } = props;
  const subject = unlimitedRenewalFailureEmailSubject(props);

  return (
    <WorkspaceEmailLayout locale={locale} preview={subject}>
      <WorkspaceEmailHeading>{subject}</WorkspaceEmailHeading>
      <WorkspaceEmailBody>
        {outcomeCopy[outcome].body({}, { locale })}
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
      <WorkspaceEmailContactNote locale={locale} />
    </WorkspaceEmailLayout>
  );
}

export default UnlimitedRenewalFailureEmail;
