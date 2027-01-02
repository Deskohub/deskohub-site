import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { Link } from "react-email";
import { WorkspaceEmailNote } from "./workspace-email-content";

/**
 * Footer note telling customers they can reply to the email or write directly
 * to the Deskohub Workspace mailbox, with a clickable `mailto:` link.
 */
export function WorkspaceEmailContactNote({
  locale,
}: {
  readonly locale: Locale;
}) {
  const email = workspaceSiteConstants.contact.infoEmail;
  const copy = m.emailCustomerReplyOrWrite({ email }, { locale });
  const emailIndex = copy.indexOf(email);

  if (emailIndex < 0) {
    return (
      <WorkspaceEmailNote>
        {copy}{" "}
        <Link className="text-navy underline" href={`mailto:${email}`}>
          {email}
        </Link>
      </WorkspaceEmailNote>
    );
  }

  return (
    <WorkspaceEmailNote>
      {copy.slice(0, emailIndex)}
      <Link className="text-navy underline" href={`mailto:${email}`}>
        {email}
      </Link>
      {copy.slice(emailIndex + email.length)}
    </WorkspaceEmailNote>
  );
}
