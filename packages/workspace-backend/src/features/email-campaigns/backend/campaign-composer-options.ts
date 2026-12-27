import {
  AdministrationCampaignLocale,
  AdministrationCampaignPurpose,
  EmailId,
  EmailTriggerEvent,
  emailDocumentRequiredTriggers,
} from "@deskohub/workspace-admin-api";
import { campaignContentLocaleOrder } from "@deskohub/workspace-email-body/features/email-campaigns/recipient-locale";
import { Context, Effect, Layer, Schema } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { listDiscountGroups } from "../../discounts/discount-groups";
import {
  isPublishedEmailCompatibleWithDelivery,
  listCampaignEmailPublications,
} from "./campaign-published-email";

/** A published reusable email the campaign composer can offer. */
export const PublishedCampaignEmail = Schema.Struct({
  emailId: EmailId,
  title: Schema.String,
  /** An older backend lists marketing emails only, without their purpose. */
  purpose: AdministrationCampaignPurpose.pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed("marketing" as const))
  ),
  locales: Schema.Array(AdministrationCampaignLocale),
  compatibleWithOnce: Schema.Boolean,
  compatibleWithAutomated: Schema.Boolean,
  requiredTriggers: Schema.Array(EmailTriggerEvent),
});
export type PublishedCampaignEmail = typeof PublishedCampaignEmail.Type;

/** Every published reusable email, with what the composer needs to offer it. */
export const listPublishedCampaignEmails = Effect.flatMap(
  WorkspaceDatabase,
  ({ db }) =>
    listCampaignEmailPublications(db).pipe(
      Effect.map((rows) =>
        rows.map(
          ({ emailId, title, document }): PublishedCampaignEmail => ({
            emailId,
            title,
            purpose: document.purpose,
            locales: campaignContentLocaleOrder.filter((locale) =>
              Object.hasOwn(document.translations, locale)
            ),
            compatibleWithOnce: isPublishedEmailCompatibleWithDelivery(
              document,
              "once"
            ),
            compatibleWithAutomated: isPublishedEmailCompatibleWithDelivery(
              document,
              "automated"
            ),
            requiredTriggers: emailDocumentRequiredTriggers(document),
          })
        )
      )
    )
);

/** Published emails Workspace RPC carried. */
export const decodePublishedCampaignEmails = Schema.decodeUnknownEffect(
  Schema.Array(PublishedCampaignEmail)
);

/** The Dotypos discount groups an audience can filter by, IDs as text. */
export const listAudienceDiscountGroups = listDiscountGroups.pipe(
  Effect.map((groups) =>
    groups.map(({ id, name }) => ({ id: String(id), name }))
  )
);

/** Where the campaign composer reads its published emails. */
export class PublishedCampaignEmails extends Context.Service<
  PublishedCampaignEmails,
  {
    readonly list: Effect.Effect<
      readonly PublishedCampaignEmail[],
      Effect.Error<typeof listPublishedCampaignEmails>
    >;
  }
>()("@deskohub-workspace/email-campaigns/PublishedCampaignEmails") {
  static Default = Layer.effect(
    this,
    Effect.map(WorkspaceDatabase, (database) => ({
      list: listPublishedCampaignEmails.pipe(
        Effect.provideService(WorkspaceDatabase, database)
      ),
    }))
  );
}
