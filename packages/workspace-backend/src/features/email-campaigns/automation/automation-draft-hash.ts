import { createHash } from "node:crypto";
import type {
  AutomationFlowType as AutomationFlow,
  EmailId,
  EmailVersionId,
} from "@deskohub/workspace-admin-api";
import type { AudienceFilter } from "@deskohub/workspace-domain/features/email-campaigns/audience-filter";
import { canonicalAutomationFlow } from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-flow";
import { canonicalJson } from "@deskohub/workspace-domain/shared/utils/canonical-json";
import { Schema } from "effect";
import type { CampaignRow } from "../../../db/schema";
import {
  hashCampaignContent,
  hashCampaignEmailVersion,
} from "../body/campaign-content-hash";

export const AutomationDraftHash = Schema.String.pipe(
  Schema.brand("AutomationDraftHash")
).annotate({
  identifier: "AutomationDraftHash",
  description:
    "SHA-256 of an automation's publishable copy; a dry run and a version are bound to it.",
});
export type AutomationDraftHash = typeof AutomationDraftHash.Type;

/**
 * What an activation publishes: the campaign's content (or linked published
 * email version), purpose and template, its working-copy flow, and its
 * audience's current filter. A campaign row spreads into it.
 */
export type AutomationPublishableCopy = Pick<
  CampaignRow,
  "purpose" | "templateKey" | "content"
> & {
  readonly emailId?: EmailId | null;
  readonly emailVersionId?: EmailVersionId | null;
  readonly flow: AutomationFlow;
  readonly audienceFilter: AudienceFilter;
};

/**
 * Hashes the publishable copy with its flow in canonical form. Key order and
 * calendar value order do not affect the hash. Saved-audience conditions
 * hash by id, so editing that audience changes nothing.
 */
export function hashAutomationDraft(
  copy: Omit<AutomationPublishableCopy, "templateKey"> & {
    readonly templateKey: string;
  }
): AutomationDraftHash {
  const content =
    copy.emailVersionId != null
      ? hashCampaignEmailVersion(copy.emailVersionId)
      : hashCampaignContent({
          purpose: copy.purpose,
          templateKey: copy.templateKey,
          locales: copy.content,
        });
  return AutomationDraftHash.make(
    createHash("sha256")
      .update(
        canonicalJson({
          content,
          ...(copy.emailId && { emailId: copy.emailId }),
          flow: canonicalAutomationFlow(copy.flow),
          audienceFilter: copy.audienceFilter,
        })
      )
      .digest("hex")
  );
}
