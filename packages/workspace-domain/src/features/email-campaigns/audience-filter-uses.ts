import type {
  AudienceAttribute,
  CampaignEmailSourceType,
  DatePeriodType,
} from "@deskohub/workspace-admin-api";

/** Attributes, period kinds, and campaign sources, as plain lists. */
export type AudienceFilterUses = {
  readonly attributes: readonly AudienceAttribute[];
  readonly periods: readonly DatePeriodType["_tag"][];
  readonly campaignSources: readonly CampaignEmailSourceType["_tag"][];
};
