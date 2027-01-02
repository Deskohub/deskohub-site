import * as m from "@deskohub/i18n/paraglide/messages";
import { formatReservationDisplayDateTime } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { staffLocale } from "@deskohub/workspace-domain/shared/staff-locale";
import { EmailButton } from "@deskohub/workspace-email-body/features/emails/components/email-button";
import { Section, Text } from "react-email";
import {
  WorkspaceEmailHeading,
  WorkspaceEmailLabel,
} from "./_components/workspace-email-content";
import { WorkspaceEmailDetails } from "./_components/workspace-email-details";
import { WorkspaceEmailLayout } from "./_components/workspace-email-layout";

export type PassWithdrawalHeldUpEmailProps = {
  readonly passId: string;
  readonly submittedAt: Temporal.Instant;
  /** The pass in administration, which says what holds the withdrawal up. */
  readonly adminUrl: string;
};

/** The subject before the staff marker. */
export const passWithdrawalHeldUpEmailSubject = () =>
  m.withdrawalHeldUpEmailHeading({}, { locale: staffLocale });

/**
 * Tells staff a pass withdrawal doesn't finish. It carries nothing about the
 * customer: the page it links to has it all, for signed-in administrators.
 */
export function PassWithdrawalHeldUpEmail({
  passId,
  submittedAt,
  adminUrl,
}: PassWithdrawalHeldUpEmailProps) {
  const messageOptions = { locale: staffLocale };
  return (
    <WorkspaceEmailLayout
      locale={staffLocale}
      preview={passWithdrawalHeldUpEmailSubject()}
    >
      <WorkspaceEmailHeading>
        {passWithdrawalHeldUpEmailSubject()}
      </WorkspaceEmailHeading>
      <Section className="mt-5 rounded-2xl bg-cream px-5 py-5">
        <WorkspaceEmailLabel>
          {m.withdrawalNoticeActionLabel({}, messageOptions)}
        </WorkspaceEmailLabel>
        <Text className="m-0 mt-2 text-[16px] leading-[24px] text-navy">
          {m.withdrawalHeldUpEmailBody({}, messageOptions)}
        </Text>
        <Section className="mt-4">
          <EmailButton href={adminUrl} variant="secondary">
            {m.withdrawalHeldUpOpenPass({}, messageOptions)}
          </EmailButton>
        </Section>
      </Section>
      <WorkspaceEmailDetails
        details={[
          {
            label: m.checkoutStatusOrderIdLabel({}, messageOptions),
            value: passId,
          },
          {
            label: m.withdrawalSubmittedAt({}, messageOptions),
            value: m.withdrawalEmailPragueTime(
              {
                time: formatReservationDisplayDateTime(
                  submittedAt,
                  staffLocale
                ),
              },
              messageOptions
            ),
          },
        ]}
      />
    </WorkspaceEmailLayout>
  );
}
