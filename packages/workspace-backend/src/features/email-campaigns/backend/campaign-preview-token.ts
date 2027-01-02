import { createHmac, timingSafeEqual } from "node:crypto";
import type { DotyposCustomerId } from "@deskohub/dotypos";
import type { Locale } from "@deskohub/i18n/paraglide/runtime";
import type { AudienceFilter } from "@deskohub/workspace-domain/features/email-campaigns/audience-filter";
import type { CampaignPurpose } from "@deskohub/workspace-domain/features/email-campaigns/campaign-content";
import type {
  CampaignAudienceId,
  CampaignId,
} from "@deskohub/workspace-domain/features/email-campaigns/campaign-identifiers";
import { canonicalJson } from "@deskohub/workspace-domain/shared/utils/canonical-json";
import { Effect } from "effect";
import type { CampaignRow } from "../../../db/schema";
import {
  type CampaignContentHash,
  hashCampaignContent,
} from "../body/campaign-content-hash";
import {
  type CampaignEmailPublication,
  hashPublishedCampaignEmail,
} from "./campaign-published-email";
import { loadCampaignSigningKeys } from "./campaign-signing-keys";

/**
 * The canonical content hash shared by test sends, recipient previews, and
 * confirmed sends so all three agree on the campaign's content version.
 */
export const resolveCampaignContentHash = (
  campaign: Pick<
    CampaignRow,
    "purpose" | "templateKey" | "content" | "emailId"
  >,
  publication: CampaignEmailPublication | undefined
): CampaignContentHash =>
  publication
    ? hashPublishedCampaignEmail(publication)
    : hashCampaignContent({
        purpose: campaign.purpose,
        templateKey:
          campaign.emailId === null
            ? campaign.templateKey
            : `${campaign.templateKey}:missing-email:${campaign.emailId}`,
        locales: campaign.content,
      });

export type CampaignRecipientPreviewSnapshot = {
  readonly campaignId: CampaignId;
  readonly campaignTitle: string;
  readonly campaignPurpose: CampaignPurpose;
  readonly contentHash: CampaignContentHash;
  readonly audienceId: CampaignAudienceId;
  readonly audienceTitle: string;
  readonly audienceFilter: AudienceFilter;
  readonly recipients: readonly {
    readonly dotyposCustomerId: DotyposCustomerId;
    readonly locale: Locale;
  }[];
};

const canonicalPreviewPayload = (snapshot: CampaignRecipientPreviewSnapshot) =>
  canonicalJson({
    campaignId: snapshot.campaignId,
    campaignTitle: snapshot.campaignTitle,
    campaignPurpose: snapshot.campaignPurpose,
    contentHash: snapshot.contentHash,
    audienceId: snapshot.audienceId,
    audienceTitle: snapshot.audienceTitle,
    audienceFilter: snapshot.audienceFilter,
    recipients: snapshot.recipients
      .map(
        ({ dotyposCustomerId, locale }) => [dotyposCustomerId, locale] as const
      )
      .sort(([a], [b]) => {
        if (a < b) return -1;
        if (a > b) return 1;
        return 0;
      }),
  });

const previewDigest = (key: Buffer, payload: string) =>
  createHmac("sha256", key).update(payload).digest("hex");

/**
 * Derives an opaque HMAC token over the campaign's content version, audience,
 * and eligible recipients. Reveals nothing about people.
 */
export const signCampaignRecipientPreviewToken = (
  snapshot: CampaignRecipientPreviewSnapshot
) =>
  loadCampaignSigningKeys("recipient-preview").pipe(
    Effect.map(([signing]) =>
      previewDigest(signing, canonicalPreviewPayload(snapshot))
    )
  );

/**
 * Verifies a preview token against every configured signing key so secret
 * rotation does not invalidate an open send confirmation dialog.
 */
export const verifyCampaignRecipientPreviewToken = (
  snapshot: CampaignRecipientPreviewSnapshot,
  token: string
) =>
  loadCampaignSigningKeys("recipient-preview").pipe(
    Effect.map((keys) => {
      const payload = canonicalPreviewPayload(snapshot);
      const presented = Buffer.from(token, "utf8");
      return keys.some((key) => {
        const expected = Buffer.from(previewDigest(key, payload), "utf8");
        return (
          expected.length === presented.length &&
          timingSafeEqual(expected, presented)
        );
      });
    })
  );
