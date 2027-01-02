import {
  type EmailDocument,
  emailDocumentDiscountIds,
} from "@deskohub/workspace-admin-api";
import { WorkspaceTransaction } from "@deskohub/workspace-backend/db/database.service";
import {
  discounts,
  emailCampaignAutomationRuns,
  emailCampaignAutomations,
  emailCampaignAutomationVersions,
  emailCampaigns,
} from "@deskohub/workspace-backend/db/schema";
import { emailVersions } from "@deskohub/workspace-backend/db/schema/emails";
import type { StoredDiscountId } from "@deskohub/workspace-domain/features/discounts/persistence-contracts";
import { AutomationFlowInvalid } from "@deskohub/workspace-domain/features/email-campaigns/automation/errors";
import { and, asc, eq, exists, inArray, ne, or, sql } from "drizzle-orm";
import { Effect } from "effect";

/**
 * Verifies that every discount the linked email issues codes from still
 * exists. Activation passes `lock: true` (`FOR SHARE` in id order, after the
 * `emails` row) so a concurrent delete waits and then sees the version in use;
 * readiness checks pass `lock: false`.
 */
export const checkLinkedEmailDiscounts = Effect.fn("checkLinkedEmailDiscounts")(
  function* (document: EmailDocument, options: { readonly lock: boolean }) {
    const discountIds = [...emailDocumentDiscountIds(document)].sort();
    if (discountIds.length === 0) return;
    const { db } = yield* WorkspaceTransaction;
    const query = db
      .select({ id: discounts.id })
      .from(discounts)
      .where(inArray(discounts.id, discountIds))
      .orderBy(asc(discounts.id));
    const found = yield* options.lock ? query.for("share") : query;
    if (found.length < discountIds.length) {
      return yield* new AutomationFlowInvalid({
        message:
          "The linked email issues codes from a discount that no longer exists. Choose another discount in the email and publish it again.",
      });
    }
  }
);

/**
 * Activation: locks every discount the linked email issues codes from
 * `FOR SHARE`, in id order, after the `emails` row. A discount deleted
 * meanwhile fails the activation; one locked here can't be deleted until
 * the activation commits, and then counts as in use.
 */
export const lockLinkedEmailDiscounts = (document: EmailDocument) =>
  checkLinkedEmailDiscounts(document, { lock: true });

/**
 * Whether an automation still issues codes from the discount: the frozen
 * email of the live version of an active or paused automated campaign, or
 * of any version with runs that haven't ended. Drafts and archived
 * campaigns with ended runs don't count. A non-locking recheck after the
 * caller locked the discount `FOR UPDATE`; it takes no automation or
 * campaign lock.
 */
export const automationEmailsUseDiscount = Effect.fn(
  "automationEmailsUseDiscount"
)(function* (discountId: StoredDiscountId) {
  const { db } = yield* WorkspaceTransaction;
  const liveVersion = db
    .select({ id: emailCampaignAutomations.activeVersionId })
    .from(emailCampaignAutomations)
    .innerJoin(
      emailCampaigns,
      eq(emailCampaigns.id, emailCampaignAutomations.campaignId)
    )
    .where(
      and(
        eq(
          emailCampaignAutomations.activeVersionId,
          emailCampaignAutomationVersions.id
        ),
        inArray(emailCampaigns.status, ["active", "paused"])
      )
    );
  const versionWithRuns = db
    .select({ id: emailCampaignAutomationRuns.id })
    .from(emailCampaignAutomationRuns)
    .where(
      and(
        eq(
          emailCampaignAutomationRuns.campaignId,
          emailCampaignAutomationVersions.campaignId
        ),
        eq(
          emailCampaignAutomationRuns.versionId,
          emailCampaignAutomationVersions.id
        ),
        ne(emailCampaignAutomationRuns.status, "ended")
      )
    );
  // Only referenced values issue codes; `required_value_names` freezes them.
  const issuesFromDiscount = sql`exists (
    select 1 from jsonb_array_elements(${emailVersions.document} -> 'values') as value
    where value -> 'source' ->> 'kind' = 'discount'
      and value -> 'source' ->> 'discountId' = ${discountId}
      and value ->> 'name' = any(${emailVersions.requiredValueNames})
  )`;
  const rows = yield* db
    .select({ id: emailCampaignAutomationVersions.id })
    .from(emailCampaignAutomationVersions)
    .innerJoin(
      emailVersions,
      eq(emailVersions.id, emailCampaignAutomationVersions.frozenEmailVersionId)
    )
    .where(
      and(or(exists(liveVersion), exists(versionWithRuns)), issuesFromDiscount)
    )
    .limit(1);
  return rows.length > 0;
});
