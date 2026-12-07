import {
  WorkspaceCampaignEmail,
  type WorkspaceCampaignEmailProps,
} from "@deskohub/workspace-backend/emails/workspace-campaign";
import { workspaceCampaignPreviewProps } from "./_fixtures/workspace-campaign-preview-props";

/**
 * The react-email preview entry for the campaign template. Its sample body is
 * rendered through the app's rich-text renderer, so the preview props stay here.
 */
export default function WorkspaceCampaignEmailPreview(
  props: WorkspaceCampaignEmailProps
) {
  return <WorkspaceCampaignEmail {...props} />;
}

WorkspaceCampaignEmailPreview.PreviewProps = workspaceCampaignPreviewProps;
