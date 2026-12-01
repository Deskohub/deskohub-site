import { staffEmailSubject } from "@deskohub/email/backend/email-routing";
import * as m from "@deskohub/i18n/paraglide/messages";
import { staffLocale } from "@deskohub/workspace-domain/shared/staff-locale";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { Heading } from "react-email";
import { MultilineEmailText } from "./_components/multiline-email-text";
import {
  WorkspaceEmailHeading,
  WorkspaceEmailPanel,
} from "./_components/workspace-email-content";
import { WorkspaceEmailDetails } from "./_components/workspace-email-details";
import { WorkspaceEmailLayout } from "./_components/workspace-email-layout";
import { contactBusinessPreviewProps } from "./_fixtures/preview-props";
import type { WorkspaceEmailDetail } from "./workspace-email-detail";

export type ContactBusinessEmailProps = {
  readonly name: string;
  readonly email: string;
  readonly phone?: string;
  readonly message: string;
  /** ISO instant of the submission. */
  readonly submittedAt: string;
  /** Outside production the subject carries the test tag. */
  readonly environment: { readonly isProduction: boolean };
};

/** The delivered subject, test tag included, which staff inboxes preview. */
export const contactBusinessEmailSubject = ({
  name,
  environment,
}: Pick<ContactBusinessEmailProps, "name" | "environment">) =>
  staffEmailSubject(
    m.contactEmailBusinessSubject({ name }, { locale: staffLocale }),
    environment
  );

/** Staff notification of a contact form submission, in the staff locale. */
export function ContactBusinessEmail(props: ContactBusinessEmailProps) {
  const { name, email, phone, message, submittedAt } = props;
  const details: WorkspaceEmailDetail[] = [
    {
      label: m.contactEmailNameLabel({}, { locale: staffLocale }),
      value: name,
    },
    {
      label: m.contactEmailEmailLabel({}, { locale: staffLocale }),
      value: email,
    },
    ...(phone
      ? [
          {
            label: m.contactEmailPhoneLabel({}, { locale: staffLocale }),
            value: phone,
          },
        ]
      : []),
    {
      label: m.contactEmailSubmittedAtLabel({}, { locale: staffLocale }),
      value: new Date(submittedAt).toLocaleString(staffLocale, {
        dateStyle: "full",
        timeStyle: "short",
        timeZone: workspaceSiteConstants.location.timeZone,
      }),
    },
  ];

  return (
    <WorkspaceEmailLayout
      locale={staffLocale}
      preview={contactBusinessEmailSubject(props)}
    >
      <WorkspaceEmailHeading>
        {m.contactEmailBusinessHeading({}, { locale: staffLocale })}
      </WorkspaceEmailHeading>
      <WorkspaceEmailDetails details={details} />
      <Heading
        as="h2"
        className="m-0 mt-7 text-[18px] font-bold leading-[26px] text-navy"
      >
        {m.contactEmailMessageHeading({}, { locale: staffLocale })}
      </Heading>
      <WorkspaceEmailPanel>
        <MultilineEmailText value={message} />
      </WorkspaceEmailPanel>
    </WorkspaceEmailLayout>
  );
}

ContactBusinessEmail.PreviewProps = contactBusinessPreviewProps;

export default ContactBusinessEmail;
