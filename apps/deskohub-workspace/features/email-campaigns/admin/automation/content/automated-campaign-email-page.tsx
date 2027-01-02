import { loadCampaignEditorContent } from "../../campaign-page-data.server";
import { CampaignComposer } from "../../composer/campaign-composer";
import { loadCampaignComposerOptions } from "../../composer/campaign-composer-data.server";
import { campaignComposerFieldsFromCampaign } from "../../composer/campaign-composer-fields";
import { areCampaignExecutionControlsAvailable } from "../../installed-campaign-controls.server";
import type { AutomatedCampaign } from "../automated-campaign.server";

/**
 * The automated campaign's email content and audience, in the composer
 * without its one-off send controls. Edits change the working copy, which
 * goes live at the next activation; an archived campaign is read-only.
 */
export async function AutomatedCampaignEmailPage({
  automated,
}: {
  readonly automated: AutomatedCampaign;
}) {
  const [campaign, options] = await Promise.all([
    loadCampaignEditorContent(automated.campaign.id, "automated"),
    loadCampaignComposerOptions(),
  ]);
  const allowSending = areCampaignExecutionControlsAvailable();
  return (
    <CampaignComposer
      {...options}
      allowSending={allowSending}
      adminInbox={allowSending ? options.adminInbox : null}
      campaign={{
        id: campaign.id,
        contentLocales: campaign.locales,
        delivery: "automated",
        readOnly: automated.automation.status === "archived",
        automationTriggerKind: automated.automation.trigger?.kind ?? null,
      }}
      initialFields={campaignComposerFieldsFromCampaign(campaign)}
    />
  );
}
