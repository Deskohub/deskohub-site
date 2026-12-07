import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import type { ReactNode } from "react";
import {
  type WorkspaceCampaignFooter,
  WorkspaceCampaignFooterText,
} from "./_components/workspace-campaign-footer";
import { WorkspaceEmailLayout } from "./_components/workspace-email-layout";

export type WorkspaceCampaignEmailProps = {
  readonly locale: Locale;
  readonly preview: string;
  readonly body: ReactNode;
  readonly footer: WorkspaceCampaignFooter;
  readonly showHeaderArtwork?: boolean | undefined;
};

export function WorkspaceCampaignEmail({
  locale,
  preview,
  body,
  footer,
  showHeaderArtwork,
}: WorkspaceCampaignEmailProps) {
  return (
    <WorkspaceEmailLayout
      footer={<WorkspaceCampaignFooterText footer={footer} locale={locale} />}
      locale={locale}
      preview={preview}
      showHeaderArtwork={showHeaderArtwork}
    >
      {body}
    </WorkspaceEmailLayout>
  );
}
