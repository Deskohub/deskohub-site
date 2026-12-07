import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import { formatReservationDisplayDateTime } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import type { WithdrawalRefundBasis } from "@deskohub/workspace-domain/features/withdrawal/withdrawal-assessment";
import type { WithdrawableContractKind } from "@deskohub/workspace-domain/features/withdrawal/withdrawal-identifiers";
import {
  formatMoney,
  type Money,
} from "@deskohub/workspace-domain/shared/money/money";
import { emailWithBreak } from "@deskohub/workspace-domain/shared/utils/email-with-break";
import { WithdrawalRefundBreakdown } from "./_components/withdrawal-refund-breakdown";
import {
  WorkspaceEmailBody,
  WorkspaceEmailHeading,
} from "./_components/workspace-email-content";
import { WorkspaceEmailDetails } from "./_components/workspace-email-details";
import { WorkspaceEmailLayout } from "./_components/workspace-email-layout";
import { setLazyPreviewProps } from "./_fixtures/lazy-preview-props";
import { createContractWithdrawalReceiptPreviewProps } from "./_fixtures/preview-props";
import type { WorkspaceEmailDetail } from "./workspace-email-detail";

export type ContractWithdrawalReceiptEmailProps = {
  readonly contractKind?: WithdrawableContractKind;
  readonly locale: Locale;
  /** The reservation or pass order reference the customer knows. */
  readonly reference: string;
  /** The customer's name, when their profile has one. */
  readonly customerName: string | null;
  /** Where this receipt goes: the email the statement named. */
  readonly receiptEmail: string;
  readonly contractLabel: string;
  readonly submittedAt: Temporal.Instant;
  readonly paidAmount: Money;
  readonly refundAmount: Money;
  readonly refundBasis: WithdrawalRefundBasis;
};

/** The subject, which the inbox also previews. */
export const contractWithdrawalReceiptEmailSubject = ({
  locale,
}: Pick<ContractWithdrawalReceiptEmailProps, "locale">) =>
  m.withdrawalReceivedTitle({}, { locale });

/**
 * Confirms receipt of the customer's withdrawal statement in text form
 * (§1830a(5)): the statement's content, and the date and time it was sent.
 */
export function ContractWithdrawalReceiptEmail(
  props: ContractWithdrawalReceiptEmailProps
) {
  const { locale, refundBasis } = props;
  const pass =
    props.contractKind === "unlimited-pass" ||
    props.contractKind === "entry-pack";

  return (
    <WorkspaceEmailLayout
      locale={locale}
      preview={contractWithdrawalReceiptEmailSubject(props)}
    >
      <WorkspaceEmailHeading>
        {m.withdrawalReceivedTitle({}, { locale })}
      </WorkspaceEmailHeading>
      {!pass && (
        <WorkspaceEmailBody>
          {m.withdrawalReceiptEmailBody({}, { locale })}
        </WorkspaceEmailBody>
      )}
      <WorkspaceEmailDetails
        details={contractWithdrawalReceiptDetails(props)}
        wrapWords
      />
      {refundBasis.kind === "partial" && (
        <WithdrawalRefundBreakdown
          locale={locale}
          paidAmount={props.paidAmount}
          refundAmount={props.refundAmount}
          refundBasis={refundBasis}
          refundLabel={(pass
            ? m.passWithdrawalRefundTotal
            : m.withdrawalRefundAmount)({}, { locale })}
        />
      )}
      {pass && props.refundAmount.value > 0 && (
        <WorkspaceEmailBody>
          {m.passWithdrawalRefundNote({}, { locale })}
        </WorkspaceEmailBody>
      )}
    </WorkspaceEmailLayout>
  );
}

/**
 * The statement as submitted: the reservation, who sent it, where the
 * receipt goes, when it was sent, and (for a full refund) the refund.
 */
export const contractWithdrawalReceiptDetails = ({
  contractKind,
  locale,
  reference,
  customerName,
  receiptEmail,
  contractLabel,
  submittedAt,
  refundAmount,
  refundBasis,
}: ContractWithdrawalReceiptEmailProps): readonly WorkspaceEmailDetail[] => [
  {
    label:
      contractKind === "unlimited-pass" || contractKind === "entry-pack"
        ? m.checkoutStatusOrderIdLabel({}, { locale })
        : m.withdrawalReservationReference({}, { locale }),
    value: reference,
  },
  {
    label:
      contractKind === "unlimited-pass" || contractKind === "entry-pack"
        ? m.withdrawalEmailContractLabel({}, { locale })
        : m.withdrawalReservationLabel({}, { locale }),
    value: contractLabel,
  },
  ...(customerName
    ? [
        {
          label: m.withdrawalCustomerName({}, { locale }),
          value: customerName,
        },
      ]
    : []),
  {
    label: m.withdrawalEmailEmailLabel({}, { locale }),
    value: emailWithBreak(receiptEmail),
  },
  {
    label: m.withdrawalSubmittedAt({}, { locale }),
    value: m.withdrawalEmailPragueTime(
      { time: formatReservationDisplayDateTime(submittedAt, locale) },
      { locale }
    ),
  },
  ...(refundBasis.kind === "full"
    ? [
        {
          label: (contractKind === "unlimited-pass" ||
            contractKind === "entry-pack"
            ? m.passWithdrawalRefundTotal
            : m.withdrawalRefundAmount)({}, { locale }),
          value: formatMoney(refundAmount, locale),
        },
      ]
    : []),
];

setLazyPreviewProps(
  ContractWithdrawalReceiptEmail,
  createContractWithdrawalReceiptPreviewProps
);

export default ContractWithdrawalReceiptEmail;
