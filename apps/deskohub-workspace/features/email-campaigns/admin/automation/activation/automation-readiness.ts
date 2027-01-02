import type {
  AdministrationCampaignAudience,
  AdministrationCampaignDetail,
  AutomationDetail,
} from "@deskohub/workspace-admin-api";
import {
  type AdministrationHref,
  administrationHref,
} from "@/features/administration/administration-href";
import { audienceSingleLocale } from "../../../audience-filter";
import { isPassReminderKind } from "../../../automation/automation-triggers";
import { campaignFallbackLocale } from "../../../recipient-locale";

export type AutomationReadinessBlockerKind =
  | "missing-flow"
  | "pass-reminder-purpose"
  | "missing-audience"
  | "archived-audience"
  | "linked-email-unavailable"
  | "missing-email"
  | "missing-fallback-content";

export type AutomationReadinessBlocker = {
  readonly kind: AutomationReadinessBlockerKind;
  readonly section: "flow" | "email";
  readonly href: AdministrationHref;
};

/**
 * Everything missing from an automation's working copy before it can run a
 * dry run and activate. Each blocker links directly to the tab where it is
 * fixed, mirroring the reusable email editor's problem summary.
 */
export function automationReadinessBlockers({
  campaign,
  automation,
  audience,
}: {
  readonly campaign: AdministrationCampaignDetail;
  readonly automation: AutomationDetail;
  /**
   * The campaign's selected audience when resolved; `null` if missing or
   * unset; `undefined` when not preloaded.
   */
  readonly audience?: AdministrationCampaignAudience | null;
}): readonly AutomationReadinessBlocker[] {
  if (
    automation.status === "archived" ||
    automation.activation._tag === "Published"
  ) {
    return [];
  }

  const params = { campaignId: campaign.id };
  const flowHref = administrationHref(
    "/[locale]/admin/email-campaigns/[campaignId]",
    params
  );
  const emailHref = administrationHref(
    "/[locale]/admin/email-campaigns/[campaignId]/email",
    params
  );

  const blockers: AutomationReadinessBlocker[] = [];

  if (automation.flow === null) {
    blockers.push({
      kind: "missing-flow",
      section: "flow",
      href: flowHref,
    });
  } else if (
    automation.trigger !== null &&
    isPassReminderKind(automation.trigger.kind) &&
    campaign.purpose !== "marketing"
  ) {
    blockers.push({
      kind: "pass-reminder-purpose",
      section: "email",
      href: emailHref,
    });
  }

  if (campaign.audienceId === null || audience === null) {
    blockers.push({
      kind: "missing-audience",
      section: "email",
      href: emailHref,
    });
  } else if (audience !== undefined && audience.archivedAt !== null) {
    blockers.push({
      kind: "archived-audience",
      section: "email",
      href: emailHref,
    });
  }

  if (campaign.emailId !== undefined && campaign.locales.length === 0) {
    blockers.push({
      kind: "linked-email-unavailable",
      section: "email",
      href: emailHref,
    });
  } else if (campaign.locales.length === 0) {
    blockers.push({
      kind: "missing-email",
      section: "email",
      href: emailHref,
    });
  } else {
    const singleLocale = audience
      ? audienceSingleLocale(audience.filter)
      : undefined;
    const covered = singleLocale
      ? campaign.locales.includes(singleLocale) ||
        campaign.locales.includes(campaignFallbackLocale)
      : campaign.locales.includes(campaignFallbackLocale);
    if (!covered) {
      blockers.push({
        kind: "missing-fallback-content",
        section: "email",
        href: emailHref,
      });
    }
  }

  return blockers;
}
