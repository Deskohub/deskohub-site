import "server-only";

import type {
  AdministrationCampaignDetail,
  AutomationDetail,
} from "@deskohub/workspace-admin-api";
import { Effect } from "effect";
import { cache } from "react";
import { AdministrationRecordNotFound } from "@/features/administrators/server/administration-request.server";
import type { CampaignId } from "../../campaign-identifiers";
import {
  type CampaignPageInvoker,
  isInstalledOperationNotFound,
  runCampaignPage,
} from "../installed-campaigns.server";

/** An automated campaign with its automation, as its admin pages show it. */
export interface AutomatedCampaign {
  readonly campaign: AdministrationCampaignDetail;
  readonly automation: AutomationDetail;
}

const readAutomatedCampaign = Effect.fn("loadAutomatedCampaign")(
  function* <R>(invoke: CampaignPageInvoker<R>, campaignId: CampaignId) {
    const campaign = yield* invoke("getCampaign", {
      campaignId,
    });
    if (campaign.delivery !== "automated") {
      return yield* new AdministrationRecordNotFound();
    }
    const automation = yield* invoke("getAutomation", {
      campaignId,
    });
    return { campaign, automation };
  },
  Effect.catchIf(isInstalledOperationNotFound, () =>
    Effect.fail(new AdministrationRecordNotFound())
  )
);

/**
 * The automated campaign an automation route shows, or the not-found page
 * for a missing or one-off campaign.
 */
export const loadAutomatedCampaign = cache(
  (campaignId: CampaignId): Promise<AutomatedCampaign> =>
    runCampaignPage("email-campaigns.admin.load-automated-campaign", (invoke) =>
      readAutomatedCampaign(invoke, campaignId)
    )
);
