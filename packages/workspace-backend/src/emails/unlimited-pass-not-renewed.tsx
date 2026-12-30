import * as m from "@deskohub/i18n/paraglide/messages";
import { staffLocale } from "@deskohub/workspace-domain/shared/staff-locale";
import { formatPlainDate } from "@deskohub/workspace-domain/shared/utils/date-time-format";
import type { PlainDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Link, Section, Text } from "react-email";
import type { UnlimitedRenewalProblem } from "../db/schema";
import {
  WorkspaceEmailHeading,
  WorkspaceEmailLabel,
} from "./_components/workspace-email-content";
import { WorkspaceEmailDetails } from "./_components/workspace-email-details";
import { WorkspaceEmailLayout } from "./_components/workspace-email-layout";

/** What kept the renewal from giving a pass, or what became of its payment. */
export type UnlimitedPassNotRenewedReason =
  | UnlimitedRenewalProblem
  | "payment-unconfirmed"
  | "refund-due";

export type UnlimitedPassNotRenewedEmailProps = {
  readonly passId: string;
  readonly renewalOn: PlainDate;
  readonly reason: UnlimitedPassNotRenewedReason;
  /** The pass in administration. */
  readonly adminUrl: string;
};

const reasons = {
  "dotypos-unavailable": m.unlimitedRenewalStaffReasonDotypos,
  "desk-unavailable": m.unlimitedRenewalStaffReasonDesk,
  "terms-or-price-changed": m.unlimitedRenewalStaffReasonTerms,
  "card-missing": m.unlimitedRenewalStaffReasonCard,
  "billing-incomplete": m.unlimitedRenewalStaffReasonBilling,
  "reminder-not-sent": m.unlimitedRenewalStaffReasonReminder,
  "payment-unconfirmed": m.unlimitedRenewalStaffReasonUnconfirmed,
  "refund-due": m.unlimitedRenewalStaffReasonRefunded,
  "pass-changed": m.unlimitedRenewalStaffReasonOther,
  "checkout-open": m.unlimitedRenewalStaffReasonOther,
  other: m.unlimitedRenewalStaffReasonOther,
} satisfies Record<
  UnlimitedPassNotRenewedReason,
  typeof m.unlimitedRenewalStaffReasonOther
>;

const copyOf = (reason: UnlimitedPassNotRenewedReason) => {
  switch (reason) {
    case "refund-due":
      return {
        heading: m.unlimitedRenewalStaffRefundEmailHeading,
        body: m.unlimitedRenewalStaffRefundEmailBody,
      };
    case "payment-unconfirmed":
      return {
        heading: m.unlimitedRenewalStaffUnconfirmedEmailHeading,
        body: m.unlimitedRenewalStaffUnconfirmedEmailBody,
      };
    default:
      return {
        heading: m.unlimitedRenewalStaffEmailHeading,
        body: m.unlimitedRenewalStaffEmailBody,
      };
  }
};

/** The subject before the staff marker. */
export const unlimitedPassNotRenewedEmailSubject = (
  reason: UnlimitedPassNotRenewedReason
) => copyOf(reason).heading({}, { locale: staffLocale });

/**
 * Tells staff that a renewal gave no pass and what is left for them to do. It carries nothing about
 * the customer: the page it links to has it, for signed-in administrators.
 */
export function UnlimitedPassNotRenewedEmail({
  passId,
  renewalOn,
  reason,
  adminUrl,
}: UnlimitedPassNotRenewedEmailProps) {
  const messageOptions = { locale: staffLocale };
  return (
    <WorkspaceEmailLayout
      locale={staffLocale}
      preview={unlimitedPassNotRenewedEmailSubject(reason)}
    >
      <WorkspaceEmailHeading>
        {unlimitedPassNotRenewedEmailSubject(reason)}
      </WorkspaceEmailHeading>
      <Section className="mt-5 rounded-2xl bg-cream px-5 py-5">
        <WorkspaceEmailLabel>
          {m.withdrawalNoticeActionLabel({}, messageOptions)}
        </WorkspaceEmailLabel>
        <Text className="m-0 mt-2 text-[16px] leading-[24px] text-navy">
          {copyOf(reason).body({}, messageOptions)}
        </Text>
        <Link
          className="mt-4 inline-block rounded-full bg-navy px-6 py-3 text-[14px] font-bold leading-[20px] text-white no-underline"
          href={adminUrl}
          style={{ backgroundColor: "#00024f", color: "#ffffff" }}
        >
          {m.withdrawalHeldUpOpenPass({}, messageOptions)}
        </Link>
      </Section>
      <WorkspaceEmailDetails
        details={[
          {
            label: m.unlimitedRenewalStaffReasonLabel({}, messageOptions),
            value: reasons[reason]({}, messageOptions),
          },
          {
            label: m.unlimitedRenewalPaymentFailedDateLabel({}, messageOptions),
            value: formatPlainDate({
              date: Temporal.PlainDate.from(renewalOn),
              locale: staffLocale,
            }),
          },
          {
            label: m.checkoutStatusOrderIdLabel({}, messageOptions),
            value: passId,
          },
        ]}
        wrapWords
      />
    </WorkspaceEmailLayout>
  );
}
