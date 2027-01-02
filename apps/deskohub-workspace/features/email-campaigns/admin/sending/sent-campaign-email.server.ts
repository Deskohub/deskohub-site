import "server-only";

import type { AdministrationCampaignDetailType } from "@deskohub/workspace-admin-api";
import { Effect } from "effect";
import { campaignLocaleEntries, campaignLocales } from "../../recipient-locale";
import {
  type CampaignPageInvoker,
  isInstalledCampaignDomainError,
  runCampaignPage,
} from "../installed-campaigns.server";

const sentCampaignEmails = <R>(
  invoke: CampaignPageInvoker<R>,
  campaign: AdministrationCampaignDetailType
) =>
  Effect.gen(function* () {
    if (campaign.emailId) {
      return yield* Effect.forEach(campaign.locales, (locale) =>
        invoke("previewCampaignTemplate", {
          templateKey: campaign.templateKey,
          preview: { _tag: "Campaign", campaignId: campaign.id, locale },
        }).pipe(
          Effect.map(({ subject, preheader, html }) => ({
            locale,
            subject,
            preheader: preheader ?? "",
            html,
          })),
          Effect.catchIf(isInstalledCampaignDomainError, (error) =>
            Effect.logError(
              "Sent campaign sample failed to render",
              error
            ).pipe(
              Effect.as({
                locale,
                subject: "",
                preheader: "",
                html: undefined,
              })
            )
          )
        )
      );
    }
    return yield* Effect.forEach(
      campaignLocaleEntries(campaign.content, campaignLocales),
      ([locale, content]) =>
        invoke("previewCampaignTemplate", {
          templateKey: campaign.templateKey,
          preview: { _tag: "Campaign", campaignId: campaign.id, locale },
        }).pipe(
          Effect.map(({ html }): string | undefined => html),
          Effect.catchIf(isInstalledCampaignDomainError, (error) =>
            Effect.logError("Sent campaign email failed to render", error).pipe(
              Effect.as(undefined)
            )
          ),
          Effect.map((html) => ({
            locale,
            subject: content.subject,
            preheader: content.preheader,
            html,
          }))
        )
    );
  }).pipe(Effect.withSpan("loadSentCampaignEmails"));

/**
 * Each locale the campaign has content for, Czech first, rendered as the
 * recipients got it. A locale that fails to render with a domain error keeps
 * its subject and preheader and has no HTML; auth and transport failures
 * propagate.
 */
export const loadSentCampaignEmails = (
  campaign: AdministrationCampaignDetailType
) =>
  runCampaignPage("email-campaigns.admin.render-sent-campaign", (invoke) =>
    sentCampaignEmails(invoke, campaign)
  );
