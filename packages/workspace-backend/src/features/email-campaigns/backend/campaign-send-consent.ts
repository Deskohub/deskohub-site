import type { DotyposCustomerId } from "@deskohub/dotypos";
import type { CampaignPurpose } from "@deskohub/workspace-domain/features/email-campaigns/campaign-content";
import type { CampaignSendId } from "@deskohub/workspace-domain/features/email-campaigns/campaign-identifiers";
import { and, eq, inArray, ne, notExists } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { type AnyPgColumn, alias } from "drizzle-orm/pg-core";
import { Effect } from "effect";
import type { WorkspaceDatabaseClient } from "../../../db/database.service";
import { qualifiedColumn } from "../../../db/qualified-column";
import {
  customerMarketingConsents,
  emailCampaignAutomationFireAddresses as fireAddresses,
  emailCampaignAutomationRuns as runs,
} from "../../../db/schema";
import { marketingConsentState } from "../../legal/backend/marketing-consent-ledger";

const ownAddress = alias(fireAddresses, "own_address");
const sharedAddress = alias(fireAddresses, "shared_address");

/**
 * Whether marketing consent lets a send mail its recipient: theirs and, for
 * a schedule fire, that of every customer of the fire sharing their address.
 * It is the one consent check between a send's creation and its requests.
 */
export const sendConsentActive = (
  db: Pick<WorkspaceDatabaseClient, "select">,
  send: {
    readonly sendId: CampaignSendId;
    readonly recipient: AnyPgColumn<{ data: DotyposCustomerId }>;
  }
) =>
  and(
    eq(marketingConsentState(send.recipient), "active"),
    notExists(
      db
        .select({ dotyposCustomerId: sharedAddress.dotyposCustomerId })
        .from(runs)
        .innerJoin(
          ownAddress,
          and(
            eq(ownAddress.campaignId, runs.campaignId),
            eq(ownAddress.fireAt, runs.triggerAt),
            eq(ownAddress.dotyposCustomerId, runs.dotyposCustomerId)
          )
        )
        .innerJoin(
          sharedAddress,
          eq(sharedAddress.addressKey, ownAddress.addressKey)
        )
        .where(
          and(
            eq(runs.sendId, send.sendId),
            eq(runs.triggerKind, "schedule"),
            eq(runs.dotyposCustomerId, qualifiedColumn(send.recipient)),
            ne(marketingConsentState(sharedAddress.dotyposCustomerId), "active")
          )
        )
    )
  );

/** The recipients of a send whose consent lets it mail them now. */
export const consentingSendRecipients = (input: {
  readonly db: WorkspaceDatabaseClient;
  readonly sendId: CampaignSendId;
  readonly purpose: CampaignPurpose;
  readonly customerIds: readonly DotyposCustomerId[];
}): Effect.Effect<ReadonlySet<DotyposCustomerId>, EffectDrizzleQueryError> =>
  input.purpose === "marketing"
    ? input.db
        .select({
          dotyposCustomerId: customerMarketingConsents.dotyposCustomerId,
        })
        .from(customerMarketingConsents)
        .where(
          and(
            inArray(customerMarketingConsents.dotyposCustomerId, [
              ...input.customerIds,
            ]),
            sendConsentActive(input.db, {
              sendId: input.sendId,
              recipient: customerMarketingConsents.dotyposCustomerId,
            })
          )
        )
        .pipe(
          Effect.map(
            (rows) =>
              new Set(rows.map(({ dotyposCustomerId }) => dotyposCustomerId))
          )
        )
    : Effect.succeed(new Set(input.customerIds));
