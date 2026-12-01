import type { ReactNode } from "react";
import type { Locale } from "@/features/i18n";
import {
  type WorkspaceCampaignFooter,
  WorkspaceCampaignFooterText,
} from "./_components/workspace-campaign-footer";
import { WorkspaceEmailLayout } from "./_components/workspace-email-layout";
import { workspaceCampaignPreviewProps } from "./_fixtures/workspace-campaign-preview-props";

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

WorkspaceCampaignEmail.PreviewProps = workspaceCampaignPreviewProps;

export default WorkspaceCampaignEmail;
