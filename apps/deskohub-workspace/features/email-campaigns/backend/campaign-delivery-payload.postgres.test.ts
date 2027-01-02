import "@/shared/testing/workspace-test-env";

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  DotyposCloudIdSchema,
  type DotyposCustomer,
  type DotyposCustomerId,
  DotyposCustomerIdSchema,
} from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { EmailConfigTag, EmailServiceTag } from "@deskohub/email";
import { makeEmailProviderFake } from "@deskohub/email/testing";
import { testEmailAddress } from "@deskohub/test-email";
import { Effect, Layer, Option, Schema } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { customerMarketingConsents } from "@/db/schema";
import type { Locale } from "@/features/i18n";
import { connectWorkspacePostgresTestDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { makeAutomatedCampaignSend } from "../automation/backend/automated-campaign-send";
import type {
  CampaignLocalizedContent,
  CampaignPurpose,
} from "../body/campaign-content";
import {
  type CampaignSendId,
  campaignIdSchema,
  campaignSendIdSchema,
} from "../campaign-identifiers";
import { CampaignDeliveryService } from "./campaign-delivery.service";
import { campaignDeliveryTestLayer } from "./campaign-delivery.test-utils";
import { CampaignEmailConfig } from "./campaign-email.config";
import {
  deleteAutomatedCampaigns,
  seedAutomatedCampaign,
  seedAutomatedSend,
  seedAutomationVersion,
  seedCampaignSend,
  seedPublishedEmail,
  writtenEmailDocumentFixture,
} from "./email-campaigns.test-utils";

/**
 * Pins the exact payload a delivery batch requests, as `JSON.stringify`
 * writes its messages, and the payload hash its batch row stores, for fixed
 * synthetic inputs. A batch whose outcome is unknown is replayed only while
 * its re-rendered payload hashes the same, so a change to these values makes
 * every `requested` batch `unconfirmed`. Change them only for a deliberate
 * rendering change, after comparing the delivery messages from the base and
 * the change.
 */
const pinnedPayloadHashes = {
  "one-off marketing":
    "b4b04305f46e2ff95ef87fa4202068c9684210ccd6e395ba03fecf8d5c0ae5dd",
  "one-off operational":
    "4a10e7592a2e4a9d636b766b110038673e8d0cd702756155cfdb768dbb474a9d",
  "automated marketing":
    "26570aee151a9279567b0c107fb169b80b33b759c8ee103f37fec81e405d6241",
  "automated operational":
    "bb6beda578db4b21c628a1a9d00c4d161fa987046dacacb647c72af6b4437375",
} as const;

const sendIds = {
  "one-off marketing": campaignSendIdSchema.make(
    "019a5c55-0000-7000-8000-000000000001"
  ),
  "one-off operational": campaignSendIdSchema.make(
    "019a5c55-0000-7000-8000-000000000002"
  ),
  "automated marketing": campaignSendIdSchema.make(
    "019a5c55-0000-7000-8000-000000000003"
  ),
  "automated operational": campaignSendIdSchema.make(
    "019a5c55-0000-7000-8000-000000000004"
  ),
} as const satisfies Record<keyof typeof pinnedPayloadHashes, CampaignSendId>;

const recipients: readonly {
  readonly dotyposCustomerId: DotyposCustomerId;
  readonly locale: Locale;
}[] = [
  {
    dotyposCustomerId: DotyposCustomerIdSchema.make("payload-pin-ada"),
    locale: "cs-CZ",
  },
  {
    dotyposCustomerId: DotyposCustomerIdSchema.make("payload-pin-grace"),
    locale: "en-US",
  },
];

const profiles = recipients.map(
  ({ dotyposCustomerId }) =>
    ({
      id: dotyposCustomerId,
      _cloudId: DotyposCloudIdSchema.make("cloud"),
      email: testEmailAddress(dotyposCustomerId),
      points: "0",
      flags: "0",
      display: true,
      deleted: false,
    }) satisfies DotyposCustomer
);

const paragraph = (text: string) => ({
  formatVersion: 1 as const,
  doc: {
    type: "doc" as const,
    content: [
      { type: "paragraph" as const, content: [{ type: "text", text }] },
    ],
  },
});

const content: CampaignLocalizedContent = {
  "cs-CZ": {
    subject: "Zkušební předmět",
    preheader: "Zkušební úvod",
    body: paragraph("Zkušební obsah zprávy."),
  },
  "en-US": {
    subject: "Sample subject",
    preheader: "Sample preheader",
    body: paragraph("Sample message body."),
  },
};

const sha256 = (payload: string) =>
  createHash("sha256").update(payload).digest("hex");

const testDatabase = await connectWorkspacePostgresTestDatabase();

describe.skipIf(!testDatabase)(
  "campaign delivery payload on disposable Postgres",
  () => {
    if (!testDatabase) return;
    const { db, pool } = testDatabase;
    const customerIds = recipients.map(
      ({ dotyposCustomerId }) => dotyposCustomerId
    );

    /** Removes the fixed rows, including any an interrupted run left. */
    const removePinnedRows = async () => {
      const { rows } = await pool.query<{ campaign_id: unknown }>(
        "select campaign_id from email_campaign_sends where id = any($1)",
        [Object.values(sendIds)]
      );
      const decodeCampaignId = Schema.decodeUnknownSync(campaignIdSchema);
      await deleteAutomatedCampaigns(
        db,
        rows.map(({ campaign_id }) => decodeCampaignId(campaign_id))
      );
      await pool.query(
        "delete from customer_marketing_consents where dotypos_customer_id = any($1)",
        [customerIds]
      );
    };

    beforeEach(async () => {
      await removePinnedRows();
      const grantedAt = Temporal.Instant.from("2026-01-01T00:00:00Z");
      await Effect.runPromise(
        db.insert(customerMarketingConsents).values(
          customerIds.map((dotyposCustomerId) => ({
            dotyposCustomerId,
            documentHash: "hash",
            locale: "cs-CZ" as const,
            grantedAt,
          }))
        )
      );
    });

    afterAll(removePinnedRows);

    /** The delivery service on an email provider fake that records requests. */
    const deliveryLayer = () => {
      const provider = makeEmailProviderFake();
      const layer = campaignDeliveryTestLayer(
        Layer.mergeAll(
          makeInMemoryDotypos({ customers: profiles }).layer,
          EmailServiceTag.Default.pipe(
            Layer.provide(
              Layer.mergeAll(
                provider.layer,
                Layer.succeed(EmailConfigTag, {
                  defaultFrom: { email: testEmailAddress("campaigns") },
                })
              )
            )
          ),
          Layer.succeed(CampaignEmailConfig, {
            deploymentEnvironment: "development",
            from: { email: testEmailAddress("campaigns") },
            replyTo: { email: testEmailAddress("hello") },
            adminInbox: testEmailAddress("admin"),
          })
        )
      ).pipe(Layer.provideMerge(testDatabase.layer));
      return { layer, requests: provider.requests };
    };

    /**
     * The send made one request, of the pinned payload, and its batch row
     * stores the same hash.
     */
    const expectPinnedPayload = async (
      name: keyof typeof pinnedPayloadHashes,
      requests: ReturnType<typeof deliveryLayer>["requests"]
    ) => {
      const sendId = sendIds[name];
      const requested = requests();
      expect(requested.map(({ key, to }) => ({ key, to }))).toEqual([
        {
          key: `email-campaign:${sendId}:attempt-1:batch-0`,
          to: profiles.map(({ email }) => email),
        },
      ]);
      const [request] = requested;
      assert(request, "Expected the pinned batch request");
      expect(sha256(request.payload)).toBe(pinnedPayloadHashes[name]);
      const { rows: batches } = await pool.query(
        "select delivery_attempt, batch_index, payload_hash from email_campaign_delivery_batches where send_id = $1",
        [sendId]
      );
      expect(batches).toEqual([
        {
          delivery_attempt: 1,
          batch_index: 0,
          payload_hash: pinnedPayloadHashes[name],
        },
      ]);
    };

    /** Every purpose, with the texts stored on the campaign or in the library. */
    const cases = (["marketing", "operational"] as const).flatMap((purpose) =>
      (["its own texts", "a written library email"] as const).map(
        (source) => [purpose, source] as const
      )
    );
    const publishedEmailOf = (
      purpose: CampaignPurpose,
      source: (typeof cases)[number][1]
    ) =>
      source === "a written library email"
        ? seedPublishedEmail(db, {
            document: writtenEmailDocumentFixture({ purpose, content }),
          })
        : undefined;

    test.each(cases)(
      "a one-off %s send of %s requests the pinned payload",
      async (purpose, source) => {
        const name = `one-off ${purpose}` as const;
        const { layer, requests } = deliveryLayer();
        const sendId = sendIds[name];
        await seedCampaignSend(db, {
          sendId,
          purpose,
          content,
          publishedEmail: await publishedEmailOf(purpose, source),
          recipients,
        });

        await Effect.runPromise(
          Effect.flatMap(CampaignDeliveryService, (delivery) =>
            delivery.deliverAttempt({ sendId, deliveryAttempt: 1 })
          ).pipe(Effect.provide(layer))
        );

        await expectPinnedPayload(name, requests);
      }
    );

    test.each(cases)(
      "an automated %s send of %s requests the pinned payload",
      async (purpose, source) => {
        const name = `automated ${purpose}` as const;
        const { layer, requests } = deliveryLayer();
        const sendId = sendIds[name];
        const email = await publishedEmailOf(purpose, source);
        const campaignId = await seedAutomatedCampaign(db, {
          purpose,
          emailId: email?.emailId,
        });
        const versionId = await seedAutomationVersion(db, {
          campaignId,
          purpose,
          content,
          emailId: email?.emailId,
          frozenEmailVersionId: email?.versionId,
        });
        await seedAutomatedSend(db, {
          sendId,
          campaignId,
          versionId,
          purpose,
          recipients: [],
        });
        const read = new Map(profiles.map((profile) => [profile.id, profile]));

        await Effect.runPromise(
          Effect.gen(function* () {
            const sends = yield* makeAutomatedCampaignSend;
            const { transaction } = yield* WorkspaceDatabase;
            yield* transaction(
              sends.persistBatch({
                sendId,
                recipients,
                profiles: read,
                at: Temporal.Now.instant(),
              })
            );
            yield* sends.submit({
              sendId,
              profiles: Option.some(read),
            });
          }).pipe(Effect.provide(layer))
        );

        await expectPinnedPayload(name, requests);
      }
    );
  }
);
