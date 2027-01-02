import type { AdministrationCampaignEditorContentType } from "@deskohub/workspace-admin-api";
import { AdministrationPage } from "@/features/administration/components";
import { areCampaignExecutionControlsAvailable } from "../installed-campaign-controls.server";
import { CampaignComposer } from "./campaign-composer";
import { loadCampaignComposerOptions } from "./campaign-composer-data.server";
import {
  campaignComposerFieldsFromCampaign,
  newCampaignComposerFields,
} from "./campaign-composer-fields";

/** The composer for a Draft campaign. */
export async function CampaignComposerPage({
  campaign,
}: {
  readonly campaign: AdministrationCampaignEditorContentType;
}) {
  const options = await loadCampaignComposerOptions();
  const allowSending = areCampaignExecutionControlsAvailable();
  return (
    <AdministrationPage>
      <CampaignComposer
        {...options}
        adminInbox={allowSending ? options.adminInbox : null}
        allowSending={allowSending}
        campaign={{
          id: campaign.id,
          contentLocales: campaign.locales,
          delivery: "once",
          readOnly: false,
        }}
        initialFields={campaignComposerFieldsFromCampaign(campaign)}
      />
    </AdministrationPage>
  );
}

/** The composer for a campaign that isn't saved yet. */
export async function NewCampaignComposerPage() {
  const options = await loadCampaignComposerOptions();
  const allowSending = areCampaignExecutionControlsAvailable();
  return (
    <AdministrationPage>
      <CampaignComposer
        {...options}
        adminInbox={allowSending ? options.adminInbox : null}
        allowSending={allowSending}
        campaign={undefined}
        initialFields={newCampaignComposerFields}
      />
    </AdministrationPage>
  );
}
