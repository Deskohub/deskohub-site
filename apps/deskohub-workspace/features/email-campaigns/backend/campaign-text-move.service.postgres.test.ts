import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import {
  getCampaignEmailVersion,
  getLinkedCampaignEmail,
  writtenCampaignContent,
} from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-published-email";
import { CampaignTextMove } from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-text-move.service";
import { Effect, Layer, Logger, Option } from "effect";
import { emailCampaigns } from "@/db/schema";
import { waitForPostgresLockWaiter } from "@/shared/testing/workspace-postgres-lock-waiters.test-utils";
import { createWorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import type {
  CampaignLocalizedContent,
  CampaignPurpose,
} from "../body/campaign-content";
import { hashCampaignContent } from "../body/campaign-content-hash";
import type { CampaignId } from "../campaign-identifiers";
import {
  campaignContentFixture,
  passReminderEmailDocumentFixture,
  seedAutomatedCampaign,
  seedAutomationVersion,
  seedCampaignSend,
  seedPublishedEmail,
} from "./email-campaigns.test-utils";

const database =
  await createWorkspacePostgresSuiteDatabase("campaign_text_move");
afterAll(() => database?.close());

const customer = (name: string) =>
  DotyposCustomerIdSchema.make(`text-move-${name}`);

const germanOnly: CampaignLocalizedContent = {
  "de-DE": {
    ...campaignContentFixture("Nur auf Deutsch")["cs-CZ"],
    operationalReason: "Weil Sie Mitglied sind",
  },
};
const bilingual: CampaignLocalizedContent = {
  ...campaignContentFixture("Česky"),
  "en-US": { ...campaignContentFixture("English")["cs-CZ"], preheader: "" },
};

describe.skipIf(!database)("moving campaign texts to the library", () => {
  if (!database) return;
  const { db, pool } = database;

  const move = () =>
    Effect.runPromise(
      Effect.flatMap(CampaignTextMove, ({ run }) => run).pipe(
        Effect.provide(
          CampaignTextMove.Default.pipe(Layer.provide(database.layer))
        ),
        Effect.provide(Logger.layer([]))
      )
    );

  const insertDraft = async (
    title: string,
    purpose: CampaignPurpose,
    content: CampaignLocalizedContent
  ) => {
    const { rows } = await pool.query<{ id: CampaignId }>(
      "insert into email_campaigns (title, purpose, template_key, content) values ($1, $2, 'workspace', $3) returning id",
      [title, purpose, JSON.stringify(content)]
    );
    const id = rows[0]?.id;
    if (!id) throw new Error("Expected an inserted draft");
    return id;
  };

  /** One campaign of every kind that can hold its own text, and two without. */
  const seed = async () => {
    const marketing = await insertDraft("Marketing", "marketing", bilingual);
    const german = await insertDraft("German", "operational", germanOnly);
    const empty = await insertDraft("Empty", "marketing", {});
    const sending = await seedCampaignSend(db, {
      purpose: "operational",
      status: "sending",
      content: bilingual,
      recipients: [
        { dotyposCustomerId: customer("sent"), status: "sent" },
        { dotyposCustomerId: customer("pending"), locale: "de-DE" },
      ],
    });
    const sent = await seedCampaignSend(db, {
      purpose: "marketing",
      status: "sent",
      recipients: [{ dotyposCustomerId: customer("old"), status: "delivered" }],
    });

    const automated = await seedAutomatedCampaign(db, { purpose: "marketing" });
    const versions = await Promise.all([
      seedAutomationVersion(db, {
        campaignId: automated,
        purpose: "operational",
        versionNumber: 1,
        text: "První verze",
      }),
      seedAutomationVersion(db, {
        campaignId: automated,
        purpose: "marketing",
        versionNumber: 2,
        text: "Druhá verze",
      }),
    ]);
    await pool.query(
      "insert into email_campaign_automations (campaign_id, active_version_id) values ($1, $2)",
      [automated, versions[1]]
    );
    const archived = await seedAutomatedCampaign(db, {
      purpose: "operational",
      status: "archived",
    });
    await pool.query(
      "insert into email_campaign_automations (campaign_id) values ($1)",
      [archived]
    );

    const library = await seedPublishedEmail(db, {
      document: passReminderEmailDocumentFixture("unlimited-ending"),
    });
    const linked = await seedAutomatedCampaign(db, {
      purpose: "marketing",
      emailId: library.emailId,
    });
    await pool.query(
      "insert into email_campaign_automations (campaign_id) values ($1)",
      [linked]
    );
    return {
      marketing,
      german,
      empty,
      sending: sending.campaignId,
      sent: sent.campaignId,
      automated,
      archived,
      linked,
    };
  };

  /** Every stored row the move could touch, to show a run changed none. */
  const rows = async () => {
    const tables = [
      "email_campaigns",
      "email_campaign_automations",
      "email_campaign_automation_versions",
      "email_campaign_sends",
      "email_campaign_recipients",
      "emails",
      "email_versions",
    ];
    const read = await Promise.all(
      tables.map(async (table) => [
        table,
        (
          await pool.query(
            `select to_jsonb(t) as row from ${table} t order by to_jsonb(t)::text`
          )
        ).rows,
      ])
    );
    return Object.fromEntries(read);
  };

  const versionText = async (row: {
    readonly content: CampaignLocalizedContent;
    readonly versionId: Parameters<typeof getCampaignEmailVersion>[1] | null;
  }) => {
    if (row.versionId === null) return row.content;
    const version = await Effect.runPromise(
      getCampaignEmailVersion(db, row.versionId)
    );
    return Option.getOrThrow(
      Option.flatMap(Option.fromUndefinedOr(version), ({ document }) =>
        writtenCampaignContent(document)
      )
    );
  };

  /**
   * What each campaign, automation version and one-off send mails, under
   * which purpose and to whom, wherever its text is stored.
   */
  const outcome = async () => {
    const campaigns = await Effect.runPromise(
      db.select().from(emailCampaigns).orderBy(emailCampaigns.id)
    );
    const drafts = await Promise.all(
      campaigns
        .filter(({ status }) => status !== "sent" && status !== "sending")
        // An archived automation without a version mails nothing.
        .filter(({ status }) => status !== "archived")
        .map(async (campaign) => {
          const { content, emailId, ...rest } = campaign;
          if (emailId === null) return { ...rest, content };
          const linked = await Effect.runPromise(
            getLinkedCampaignEmail(db, campaign)
          );
          const document = Option.getOrThrow(
            Option.fromUndefinedOr(linked)
          ).document;
          return {
            ...rest,
            content: Option.getOrElse(
              writtenCampaignContent(document),
              () => document
            ),
            documentPurpose: document.purpose,
          };
        })
    );
    const { rows: versions } = await pool.query(
      `select id, campaign_id, purpose, content_hash, draft_hash, flow, audience_filter, activated_at::text,
              content, frozen_email_version_id as "versionId"
       from email_campaign_automation_versions order by id`
    );
    const { rows: sends } = await pool.query(
      `select s.id, c.purpose, c.status, s.content_hash, s.audience_filter, c.content,
              s.frozen_email_version_id as "versionId",
              (select jsonb_agg(to_jsonb(r) order by r.dotypos_customer_id) from email_campaign_recipients r where r.send_id = s.id) as recipients
       from email_campaign_sends s join email_campaigns c on c.id = s.campaign_id
       where s.automation_version_id is null order by s.id`
    );
    const spoken = (found: typeof versions) =>
      Promise.all(
        found.map(async ({ versionId, content, ...rest }) => {
          const text = await versionText({ versionId, content });
          return {
            ...rest,
            text,
            hash: hashCampaignContent({
              purpose: rest.purpose,
              templateKey: "workspace",
              locales: text,
            }),
          };
        })
      );
    return {
      drafts: drafts.map(({ documentPurpose, ...draft }) => {
        expect(documentPurpose ?? draft.purpose).toBe(draft.purpose);
        return draft;
      }),
      versions: await spoken(versions),
      sends: await spoken(sends),
    };
  };

  const ownTexts = async () =>
    (
      await pool.query<{ title: string }>(
        `select c.title from email_campaigns c where c.email_id is null and c.content <> '{}'
         union all
         select c.title from email_campaign_automation_versions v join email_campaigns c on c.id = v.campaign_id where v.email_id is null`
      )
    ).rows.map(({ title }) => title);

  test("moves every text, survives a campaign that fails midway, and changes nothing once done", async () => {
    const seeded = await seed();
    const before = await outcome();
    const untouched = await rows();

    // The automation's last write fails, after its email was already stored.
    await pool.query(`
      create function refuse_text_move() returns trigger language plpgsql as $$
      begin raise exception 'synthetic failure'; end $$;
      create trigger refuse_text_move before update on email_campaigns for each row
        when (old.id = '${seeded.automated}') execute function refuse_text_move()`);
    const interrupted = await move();
    expect(interrupted).toMatchObject({
      failed: [seeded.automated],
      remaining: 1,
    });
    expect(await outcome()).toEqual(before);
    const halfway = await rows();
    for (const table of [
      "email_campaign_automation_versions",
      "email_campaign_automations",
    ])
      expect(halfway[table]).toEqual(untouched[table]);
    const { rows: orphans } = await pool.query(
      "select title from emails e where not exists (select 1 from email_campaigns c where c.email_id = e.id)"
    );
    expect(orphans).toEqual([]);

    await pool.query("drop trigger refuse_text_move on email_campaigns");
    expect(await move()).toEqual({ moved: 1, failed: [], remaining: 0 });
    expect(await outcome()).toEqual(before);
    expect(await ownTexts()).toEqual([]);

    const done = await rows();
    expect(await move()).toEqual({ moved: 0, failed: [], remaining: 0 });
    expect(await rows()).toEqual(done);

    // Nobody was added, removed or mailed.
    expect(done.email_campaign_recipients).toEqual(
      untouched.email_campaign_recipients
    );
    // A campaign without a text of its own isn't given an email.
    const { rows: emptied } = await pool.query(
      "select email_id, content from email_campaigns where id = $1",
      [seeded.empty]
    );
    expect(emptied).toEqual([{ email_id: null, content: {} }]);
  });

  test("moves a text written after an earlier run, such as during a deploy", async () => {
    const late = await insertDraft("Late", "operational", bilingual);
    const before = await outcome();
    expect(await move()).toEqual({ moved: 1, failed: [], remaining: 0 });
    expect(await outcome()).toEqual(before);
    const { rows: moved } = await pool.query(
      "select e.title from email_campaigns c join emails e on e.id = c.email_id where c.id = $1",
      [late]
    );
    expect(moved).toEqual([{ title: "Late" }]);
  });

  test("leaves a text delivery couldn't read back from the library", async () => {
    const { rows: written } = await pool.query(
      `insert into email_campaigns (title, purpose, template_key, content)
       values ('Unreadable', 'marketing', 'workspace', '{"cs-CZ":{"subject":"Unreadable","preheader":"","body":{"formatVersion":2,"doc":{"type":"doc"}}}}')
       returning id`
    );
    const [{ id }] = written;
    expect(await move()).toEqual({ moved: 0, failed: [id], remaining: 1 });
    expect(await ownTexts()).toEqual(["Unreadable"]);
    await pool.query("delete from email_campaigns where id = $1", [id]);
  });

  test("moves the others when one campaign's stored text is broken", async () => {
    const { rows: broken } = await pool.query(
      `insert into email_campaigns (title, purpose, template_key, content)
       values ('Broken', 'marketing', 'workspace', '{"en-US":null}')
       returning id`
    );
    await insertDraft("After the broken one", "marketing", bilingual);
    const [{ id }] = broken;
    expect(await move()).toEqual({ moved: 1, failed: [id], remaining: 1 });
    expect(await ownTexts()).toEqual(["Broken"]);
    await pool.query("delete from email_campaigns where id = $1", [id]);
  });

  test("lets a delivery that holds the send finish first", async () => {
    const { campaignId, sendId } = await seedCampaignSend(db, {
      purpose: "operational",
      recipients: [{ dotyposCustomerId: customer("in-flight") }],
    });
    const delivery = await pool.connect();
    try {
      await delivery.query("begin");
      await delivery.query(
        "select 1 from email_campaign_sends where id = $1 for update",
        [sendId]
      );
      const moving = move();
      await waitForPostgresLockWaiter(pool, {
        condition: "locktype in ('transactionid', 'tuple')",
        description: "the move to wait for the delivery",
      });
      // A delivery run settles its campaign while it holds the send.
      await delivery.query(
        "update email_campaigns set status = 'sent' where id = $1",
        [campaignId]
      );
      await delivery.query("commit");
      expect(await moving).toEqual({ moved: 1, failed: [], remaining: 0 });
    } finally {
      delivery.release();
    }
  });

  test("automation versions stay immutable apart from the move itself", async () => {
    const campaignId = await seedAutomatedCampaign(db, {
      purpose: "marketing",
    });
    const versionId = await seedAutomationVersion(db, {
      campaignId,
      purpose: "marketing",
    });
    const email = await seedPublishedEmail(db, {
      document: passReminderEmailDocumentFixture("unlimited-ending"),
    });
    const link = `email_id = '${email.emailId}', frozen_email_version_id = '${email.versionId}', content = '{}'`;
    const change = (assignments: string) =>
      pool.query(
        `update email_campaign_automation_versions set ${assignments} where id = $1`,
        [versionId]
      );
    for (const assignments of [
      "content = '{}'",
      "purpose = 'operational'",
      `${link}, purpose = 'operational'`,
      `${link}, audience_filter = '{}'`,
      `${link}, flow = '{}'`,
    ])
      await expect(change(assignments)).rejects.toThrow();
    await change(link);
    // Once linked, the version is final.
    await expect(change(link)).rejects.toThrow();
    await expect(
      pool.query(
        "delete from email_campaign_automation_versions where id = $1",
        [versionId]
      )
    ).rejects.toThrow();
  });
});
