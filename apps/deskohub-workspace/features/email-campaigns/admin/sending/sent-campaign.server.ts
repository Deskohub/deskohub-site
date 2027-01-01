import "server-only";

import { Effect } from "effect";
import { cache } from "react";
import type { CampaignId } from "../../campaign-identifiers";
import {
  type CampaignPageInvoker,
  isInstalledOperationNotFound,
  runCampaignPage,
} from "../installed-campaigns.server";

const sentCampaign = <R>(
  invoke: CampaignPageInvoker<R>,
  campaignId: CampaignId
) =>
  Effect.gen(function* () {
    const { send } = yield* invoke("getCampaignSendStatus", {
      campaignId,
    });
    const audienceTitle =
      send?.audienceId == null
        ? null
        : yield* invoke("getCampaignAudience", {
            audienceId: send.audienceId,
          }).pipe(
            Effect.map((audience): string | null => audience.title),
            Effect.catchIf(isInstalledOperationNotFound, () =>
              Effect.succeed(null)
            )
          );
    return { send, audienceTitle };
  }).pipe(Effect.withSpan("loadSentCampaign"));

/**
 * The campaign's send status and the current title of the audience it
 * snapshotted.
 */
export const loadSentCampaign = cache((campaignId: CampaignId) =>
  runCampaignPage("email-campaigns.admin.load-sent-campaign", (invoke) =>
    sentCampaign(invoke, campaignId)
  )
);
