import type {
  EmailPreparationId,
  EmailVersionId,
} from "@deskohub/workspace-admin-api";
import type { CampaignSendId } from "@deskohub/workspace-domain/features/email-campaigns/campaign-identifiers";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { emailCampaignSends } from "../../../db/schema/email-campaigns";
import {
  type EmailDeliveryOutcome,
  emailPreparations,
} from "../../../db/schema/emails";

/** Pins a seeded one-off send to `versionId`, as a confirmed send is. */
export const freezeOneOffVersion = Effect.fn("test.freezeOneOffVersion")(
  function* (sendId: CampaignSendId, versionId: EmailVersionId) {
    const { db } = yield* WorkspaceDatabase;
    yield* db
      .update(emailCampaignSends)
      .set({ frozenEmailVersionId: versionId })
      .where(eq(emailCampaignSends.id, sendId));
  }
);

/** Moves a preparation from its `expected` delivery outcome to `outcome`. */
export const recordDeliveryOutcome = Effect.fn("test.recordDeliveryOutcome")(
  function* (
    preparationId: EmailPreparationId,
    expected: EmailDeliveryOutcome,
    outcome: EmailDeliveryOutcome
  ) {
    const { db } = yield* WorkspaceDatabase;
    const [row] = yield* db
      .update(emailPreparations)
      .set({ deliveryOutcome: outcome })
      .where(
        and(
          eq(emailPreparations.id, preparationId),
          eq(emailPreparations.deliveryOutcome, expected)
        )
      )
      .returning({ id: emailPreparations.id });
    if (!row)
      return yield* Effect.die(
        `The preparation's delivery outcome isn't ${expected}.`
      );
  }
);
