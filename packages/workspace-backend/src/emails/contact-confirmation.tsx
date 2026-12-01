import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { MultilineEmailText } from "./_components/multiline-email-text";
import {
  WorkspaceEmailBody,
  WorkspaceEmailHeading,
  WorkspaceEmailNote,
  WorkspaceEmailPanel,
} from "./_components/workspace-email-content";
import { WorkspaceEmailLayout } from "./_components/workspace-email-layout";
import { contactConfirmationPreviewProps } from "./_fixtures/preview-props";

export type ContactConfirmationEmailProps = {
  readonly locale: Locale;
  readonly message: string;
};

/** The subject, which the inbox also previews. */
export const contactConfirmationEmailSubject = ({
  locale,
}: Pick<ContactConfirmationEmailProps, "locale">) =>
  m.contactEmailConfirmationSubject({}, { locale });

/** Confirms a contact form submission to the visitor, quoting the message. */
export function ContactConfirmationEmail(props: ContactConfirmationEmailProps) {
  const { locale, message } = props;

  return (
    <WorkspaceEmailLayout
      locale={locale}
      preview={contactConfirmationEmailSubject(props)}
    >
      <WorkspaceEmailHeading>
        {m.contactEmailCustomerHeading({}, { locale })}
      </WorkspaceEmailHeading>
      <WorkspaceEmailBody>
        {m.contactEmailCustomerBody({}, { locale })}
      </WorkspaceEmailBody>
      <WorkspaceEmailPanel>
        <MultilineEmailText value={message} />
      </WorkspaceEmailPanel>
      <WorkspaceEmailNote>
        {m.contactEmailCustomerFollowUp(
          { email: workspaceSiteConstants.contact.infoEmail },
          { locale }
        )}
      </WorkspaceEmailNote>
    </WorkspaceEmailLayout>
  );
}

ContactConfirmationEmail.PreviewProps = contactConfirmationPreviewProps;

export default ContactConfirmationEmail;
