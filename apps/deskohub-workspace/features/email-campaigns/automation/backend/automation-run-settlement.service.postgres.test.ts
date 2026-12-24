import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import { Effect, Layer, Option } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { CampaignDeliveryStatusService } from "@/features/email-campaigns/backend/campaign-delivery-status.service";
import {
  deleteAutomatedCampaigns,
  seedAutomatedCampaign,
  seedAutomatedSend,
  seedAutomationVersion,
} from "@/features/email-campaigns/backend/email-campaigns.test-utils";
import type {
  CampaignId,
  CampaignSendId,
} from "@/features/email-campaigns/campaign-identifiers";
import type { CampaignRecipientStatus } from "@/features/email-campaigns/campaign-states";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import {
  holdPostgresTransaction,
  waitForPostgresLockWaiter,
} from "@/shared/testing/workspace-postgres-lock-waiters.test-utils";
import { connectWorkspacePostgresTestDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { AutomationRunSettlement } from "./automation-run-settlement.service";

const testDatabase = await connectWorkspacePostgresTestDatabase();

const suite = crypto.randomUUID().slice(0, 8);
const customerId = (name: string) =>
  DotyposCustomerIdSchema.make(`automation-settlement-${suite}-${name}`);

const settledAt = Temporal.Instant.from("2026-10-19T12:00:00Z");
const reportedAt = settledAt.add({ hours: 2 });

/** Each recipient status with the run outcome and reason it settles to. */
const recipients: readonly {
  readonly status: CampaignRecipientStatus;
  readonly skipReason?: string;
  readonly outcome: string;
  readonly reason: string | null;
}[] = [
  { status: "sent", outcome: "sent", reason: null },
  { status: "delivered", outcome: "sent", reason: null },
  { status: "complained", outcome: "sent", reason: null },
  { status: "bounced", outcome: "sent", reason: null },
  { status: "unconfirmed", outcome: "unconfirmed", reason: null },
  {
    status: "skipped",
    skipReason: "outside-test-domain",
    outcome: "skipped",
    reason: "outside-test-domain",
  },
  {
    status: "skipped",
    skipReason: "consent-withdrawn",
    outcome: "skipped",
    reason: "consent-withdrawn",
  },
  { status: "failed", outcome: "failed", reason: "delivery-refused" },
];

describe.skipIf(!testDatabase)(
  "automation run settlement on disposable Postgres",
  () => {
    if (!testDatabase) return;
    const { db, pool } = testDatabase;
    const campaignIds: CampaignId[] = [];

    afterAll(() => deleteAutomatedCampaigns(db, campaignIds));

    const automation = async () => {
      const campaignId = await seedAutomatedCampaign(db, {
        purpose: "marketing",
      });
      campaignIds.push(campaignId);
      const versionId = await seedAutomationVersion(db, {
        campaignId,
        purpose: "marketing",
      });
      return { campaignId, versionId };
    };

    /** Seeds a send whose runs are `sending`, one per recipient. */
    const seedSendingRuns = async (
      input: Awaited<ReturnType<typeof automation>> & {
        readonly name: string;
        readonly recipients: readonly {
          readonly status: CampaignRecipientStatus;
          readonly skipReason?: string;
        }[];
      }
    ) => {
      const customers = input.recipients.map((_, index) =>
        customerId(`${input.name}-${index}`)
      );
      const sendId = await seedAutomatedSend(db, {
        ...input,
        purpose: "marketing",
        recipients: input.recipients.map((recipient, index) => ({
          dotyposCustomerId: requireValue(
            customers[index],
            "recipient customer"
          ),
          status:
            recipient.skipReason === undefined ? recipient.status : "pending",
        })),
      });
      for (const [index, recipient] of input.recipients.entries()) {
        if (recipient.skipReason === undefined) continue;
        await pool.query(
          `update email_campaign_recipients set status = 'skipped', skip_reason = $3
           where send_id = $1 and dotypos_customer_id = $2`,
          [sendId, customers[index], recipient.skipReason]
        );
      }
      for (const customer of customers) {
        await pool.query(
          `insert into email_campaign_automation_runs
             (campaign_id, version_id, dotypos_customer_id, trigger_kind, trigger_at, status, step_id, step_entered_at, send_id)
           values ($1, $2, $3, 'account-created', now(), 'sending', 'send', now(), $4)`,
          [input.campaignId, input.versionId, customer, sendId]
        );
      }
      return { sendId, customers };
    };

    const settle = (sendId: CampaignSendId) =>
      Effect.runPromise(
        Effect.flatMap(WorkspaceDatabase, ({ transaction }) =>
          transaction(
            Effect.gen(function* () {
              const settlement = yield* AutomationRunSettlement;
              yield* settlement.settle({ sendId, at: settledAt });
            })
          )
        ).pipe(
          Effect.provide(
            Layer.mergeAll(AutomationRunSettlement.Default, testDatabase.layer)
          )
        )
      );

    const runsOf = async (sendId: CampaignSendId) => {
      const { rows } = await pool.query(
        `select r.dotypos_customer_id, r.status, r.outcome, r.outcome_reason,
                r.ended_at = $2::timestamptz as ended_at_settled,
                coalesce(json_agg(json_build_object('kind', e.kind, 'step', e.step_id, 'detail', e.detail)
                  order by e.sequence) filter (where e.run_id is not null), '[]') as timeline
         from email_campaign_automation_runs r
         left join email_campaign_automation_run_events e on e.run_id = r.id
         where r.send_id = $1
         group by r.id order by r.dotypos_customer_id`,
        [sendId, settledAt.toString()]
      );
      return Object.fromEntries(
        rows.map(({ dotypos_customer_id, ...run }) => [
          dotypos_customer_id,
          run,
        ])
      );
    };

    test("ends each sending run from its recipient's settled status", async () => {
      const seeded = await automation();
      const { sendId, customers } = await seedSendingRuns({
        ...seeded,
        name: "statuses",
        recipients,
      });

      await settle(sendId);

      expect(await runsOf(sendId)).toEqual(
        Object.fromEntries(
          recipients.map((recipient, index) => [
            customers[index],
            {
              status: "ended",
              outcome: recipient.outcome,
              outcome_reason: recipient.reason,
              ended_at_settled: true,
              timeline: [
                {
                  kind: recipient.outcome,
                  step: "send",
                  detail:
                    recipient.reason === null
                      ? {}
                      : { reason: recipient.reason },
                },
              ],
            },
          ])
        )
      );
    });

    test("leaves a pending recipient's run sending and other sends' runs alone", async () => {
      const seeded = await automation();
      const settled = await seedSendingRuns({
        ...seeded,
        name: "pending",
        recipients: [{ status: "sent" }, { status: "pending" }],
      });
      const other = await seedSendingRuns({
        ...seeded,
        name: "other",
        recipients: [{ status: "sent" }],
      });

      await settle(settled.sendId);

      const runs = await runsOf(settled.sendId);
      expect(
        runs[requireValue(settled.customers[0], "sent recipient")]
      ).toMatchObject({
        status: "ended",
        outcome: "sent",
      });
      expect(
        runs[requireValue(settled.customers[1], "pending recipient")]
      ).toMatchObject({
        status: "sending",
        outcome: null,
        timeline: [],
      });
      expect(
        (await runsOf(other.sendId))[
          requireValue(other.customers[0], "recipient of another send")
        ]
      ).toMatchObject({
        status: "sending",
        timeline: [],
      });
    });

    test("ends nothing when the send's runs already settled", async () => {
      const seeded = await automation();
      const { sendId, customers } = await seedSendingRuns({
        ...seeded,
        name: "replayed",
        recipients: [{ status: "delivered" }],
      });

      await settle(sendId);
      await settle(sendId);

      expect(
        (await runsOf(sendId))[
          requireValue(customers[0], "delivered recipient")
        ]
      ).toMatchObject({
        outcome: "sent",
        timeline: [{ kind: "sent" }],
      });
    });

    describe("a delivery report about a recipient", () => {
      /** Records the provider's report about one recipient of the send. */
      const report = (
        sendId: CampaignSendId,
        customer: ReturnType<typeof customerId>,
        type: "email.delivered" | "email.bounced" | "email.complained"
      ) =>
        Effect.runPromise(
          CampaignDeliveryStatusService.pipe(
            Effect.flatMap((statuses) =>
              statuses.record({
                type: Option.some(type),
                providerMessageId: `message-${customer}`,
                recipient: Option.some({
                  campaignSendId: sendId,
                  dotyposCustomerId: customer,
                }),
                occurredAt: reportedAt,
              })
            ),
            Effect.provide(
              CampaignDeliveryStatusService.Default.pipe(
                Layer.provide(testDatabase.layer)
              )
            )
          )
        );

      const seedOne = async (name: string, status: CampaignRecipientStatus) => {
        const seeded = await automation();
        const { sendId, customers } = await seedSendingRuns({
          ...seeded,
          name,
          recipients: [{ status }],
        });
        return { sendId, customer: requireValue(customers[0], "recipient") };
      };

      const waitForWaiterOn = (pid: number) =>
        waitForPostgresLockWaiter(pool, {
          condition: "$1 = any(pg_blocking_pids(pid))",
          values: [pid],
          description: "a waiter on the held transaction",
        });

      test("turns its unconfirmed run into a sent one, once, and keeps the customer's claim", async () => {
        const seeded = await automation();
        const reports = [
          "email.delivered",
          "email.bounced",
          "email.complained",
        ] as const;
        const { sendId, customers } = await seedSendingRuns({
          ...seeded,
          name: "late",
          recipients: [...reports, "none"].map(() => ({
            status: "unconfirmed" as const,
          })),
        });
        await pool.query(
          `insert into email_campaign_automation_customer_claims (campaign_id, dotypos_customer_id, run_id)
           select campaign_id, dotypos_customer_id, id from email_campaign_automation_runs where send_id = $1`,
          [sendId]
        );
        await settle(sendId);

        for (const _ of ["first", "repeated"]) {
          for (const [index, type] of reports.entries()) {
            await report(
              sendId,
              requireValue(customers[index], "reported recipient"),
              type
            );
          }
        }

        const unconfirmed = { kind: "unconfirmed", step: "send", detail: {} };
        const sent = { kind: "sent", step: "send", detail: {} };
        const ended = {
          status: "ended",
          outcome_reason: null,
          ended_at_settled: true,
        };
        expect(await runsOf(sendId)).toEqual(
          Object.fromEntries(
            customers.map((customer, index) => [
              customer,
              index < reports.length
                ? { ...ended, outcome: "sent", timeline: [unconfirmed, sent] }
                : {
                    ...ended,
                    outcome: "unconfirmed",
                    timeline: [unconfirmed],
                  },
            ])
          )
        );
        const { rows: claims } = await pool.query(
          "select 1 from email_campaign_automation_customer_claims where campaign_id = $1",
          [seeded.campaignId]
        );
        expect(claims).toHaveLength(customers.length);
        await pool.query(
          "delete from email_campaign_automation_customer_claims where campaign_id = $1",
          [seeded.campaignId]
        );
      });

      test("leaves a run that ended any other way as it ended", async () => {
        const { sendId, customer } = await seedOne("refused", "failed");
        await settle(sendId);

        await report(sendId, customer, "email.delivered");

        expect((await runsOf(sendId))[customer]).toMatchObject({
          outcome: "failed",
          timeline: [{ kind: "failed" }],
        });
      });

      test("is seen by a settlement that runs while it is being recorded", async () => {
        const { sendId, customer } = await seedOne(
          "report-first",
          "unconfirmed"
        );
        const recording = await holdPostgresTransaction(
          pool,
          "update email_campaign_recipients set status = 'delivered' where send_id = $1",
          [sendId]
        );

        const settlement = settle(sendId);
        await waitForWaiterOn(recording.pid).finally(recording.commit);
        await settlement;

        expect((await runsOf(sendId))[customer]).toMatchObject({
          outcome: "sent",
          timeline: [{ kind: "sent" }],
        });
      });

      test("waits for a settlement in progress and then corrects its run", async () => {
        const { sendId, customer } = await seedOne(
          "settle-first",
          "unconfirmed"
        );
        const settlement = await holdPostgresTransaction(
          pool,
          `with locked as (
             select send_id, dotypos_customer_id from email_campaign_recipients
             where send_id = $1 for update
           )
           update email_campaign_automation_runs r
           set status = 'ended', outcome = 'unconfirmed', ended_at = $2
           from locked where r.send_id = locked.send_id
             and r.dotypos_customer_id = locked.dotypos_customer_id`,
          [sendId, settledAt.toString()]
        );

        const reported = report(sendId, customer, "email.delivered");
        await waitForWaiterOn(settlement.pid).finally(settlement.commit);
        await reported;

        expect((await runsOf(sendId))[customer]).toMatchObject({
          outcome: "sent",
          timeline: [{ kind: "sent" }],
        });
      });
    });
  }
);
