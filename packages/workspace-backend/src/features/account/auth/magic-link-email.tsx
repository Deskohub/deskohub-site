import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import { Effect } from "effect";
import { Link, Section, Text } from "react-email";
import {
  WorkspaceEmailBody,
  WorkspaceEmailHeading,
  WorkspaceEmailNote,
} from "../../../emails/_components/workspace-email-content";
import { WorkspaceEmailLayout } from "../../../emails/_components/workspace-email-layout";
import { renderWorkspaceEmail } from "../../../shared/backend/email/render-react-email";
import type { MagicLinkDeliveryRequest } from "./send-magic-link-email";

type MagicLinkEmailProps = {
  readonly locale: Locale;
  readonly url: string;
  /** The sign-in code; alone on its own line in the text body. */
  readonly code?: string;
};

/**
 * Account-owned magic-link renderer. The bearer URL is embedded only in the
 * rendered body and must never reach logs, traces, or error messages.
 */
function MagicLinkEmail({ locale, url, code }: MagicLinkEmailProps) {
  return (
    <WorkspaceEmailLayout
      locale={locale}
      preview={m.accountMagicLinkEmailHeading({}, { locale })}
    >
      <WorkspaceEmailHeading>
        {m.accountMagicLinkEmailHeading({}, { locale })}
      </WorkspaceEmailHeading>
      <WorkspaceEmailBody>
        {m.accountMagicLinkEmailBody({}, { locale })}
      </WorkspaceEmailBody>
      <Section className="mt-6 text-center">
        <Link
          className="inline-block rounded-full bg-aquamarine px-7 py-3 text-sm font-bold leading-5 text-navy no-underline"
          href={url}
          rel="noopener"
          target="_blank"
        >
          {m.accountMagicLinkEmailButton({}, { locale })}
        </Link>
      </Section>
      {code && (
        <Section className="mt-7 rounded-2xl bg-cream px-5 py-5 text-center">
          <Text className="m-0 text-label text-ink">
            {m.accountMagicLinkEmailCodeIntro({}, { locale })}
          </Text>
          {/* Two inline halves read as "482 913" but keep the text line bare. */}
          <Text className="m-0 mt-2 font-bold font-mono text-navy text-otp tracking-otp">
            <span>{code.slice(0, 3)}</span>
            <span className="ml-3.5">{code.slice(3)}</span>
          </Text>
          <Text className="m-0 mt-2 text-caption text-ink-muted">
            {m.accountMagicLinkEmailCodeExpiry({}, { locale })}
          </Text>
        </Section>
      )}
      <WorkspaceEmailNote>
        {m.accountMagicLinkEmailNote({}, { locale })}
      </WorkspaceEmailNote>
    </WorkspaceEmailLayout>
  );
}

export const renderMagicLinkEmail = (request: MagicLinkDeliveryRequest) =>
  Effect.map(
    renderWorkspaceEmail(
      MagicLinkEmail({
        locale: request.locale,
        url: request.url,
        code: request.code,
      })
    ),
    (rendered) => ({
      subject: m.accountMagicLinkEmailSubject({}, { locale: request.locale }),
      ...rendered,
    })
  );
