import "@/shared/testing/workspace-test-env";

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import { resendSimulatorAddress, testEmailAddress } from "@deskohub/test-email";
import {
  AutomationFlow,
  type EmailDocument,
} from "@deskohub/workspace-admin-api";
import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import {
  fireAddressesOf,
  recordFireAddresses,
} from "@deskohub/workspace-backend/features/email-campaigns/automation/backend/automation-fire-addresses";
import { Effect, Schema } from "effect";
import { discountProductTargets, discounts } from "@/db/schema";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import type { StoredDiscountId } from "@/features/discounts/persistence-contracts";
import { storedDiscountIdSchema } from "@/features/discounts/persistence-contracts";
import { orderIdSchema } from "@/features/order";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import { createWorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { seedPublishedEmail } from "../../backend/email-campaigns.test-utils";
import type { CampaignId } from "../../campaign-identifiers";
import {
  deliverProfile,
  makeDeliverEngine,
  seedDeliverAutomation,
  seedSendReadyRuns,
  sendOnlyFlow,
} from "./deliver.test-utils";

/**
 * Automated campaigns whose frozen Email Library email issues each
 * recipient their own single-use discount code. The engine plans over
 * whole tables, so the suite runs on a database of its own, which keeps
 * its immutable email history until the database is dropped.
 */
const database = await createWorkspacePostgresSuiteDatabase(
  "automation_deliver_discount_codes"
);
afterAll(() => database?.close());

/** Monday 19 October 2026, 12:00 in Prague. */
const startedAt = Temporal.Instant.from("2026-10-19T10:00:00Z");
const runKey = crypto.randomUUID().slice(0, 8);
const customerId = (name: string) =>
  DotyposCustomerIdSchema.make(`discount-${runKey}-${name}`);

const booking =
  "https://workspace.deskohub.cz/en-US/reservation/cowork?entryTier=open-space";

/**
 * A marketing email whose Offer button pre-fills the recipient's code; a
 * `greeted` one also names the recipient from their profile.
 */
const offerEmail = (
  discountId: StoredDiscountId,
  options: { readonly greeted?: true } = {}
): typeof EmailDocument.Encoded => ({
  purpose: "marketing",
  templateKey: "workspace",
  values: [
    {
      name: "offer",
      source: {
        kind: "discount",
        discountId,
        validDays: 30,
        maxUses: 1,
        maxUsesPerCustomer: 1,
      },
    },
    ...(options.greeted
      ? [
          {
            name: "first_name",
            source: {
              kind: "customer" as const,
              path: ["profile", "customer", "displayName"],
            },
            fallback: { "cs-CZ": "zákazníku", "en-US": "there" },
          },
        ]
      : []),
  ],
  structure: [
    {
      _tag: "Offer",
      id: "offer",
      value: "offer",
      labelKey: "book",
      href: booking,
      prefillDiscountCode: true,
    },
  ],
  translations: {
    "en-US": {
      subject: [
        { _tag: "Text", text: "Synthetic cowork offer" },
        ...(options.greeted
          ? [{ _tag: "Value" as const, name: "first_name" }]
          : []),
      ],
      texts: { book: [{ _tag: "Text", text: "Book coworking" }] },
    },
    "cs-CZ": {
      subject: [{ _tag: "Text", text: "Ukázková nabídka coworkingu" }],
      texts: { book: [{ _tag: "Text", text: "Rezervovat coworking" }] },
    },
  },
});

const decodeFlow = Schema.decodeUnknownSync(AutomationFlow);

describe.skipIf(!database)(
  "automated discount codes on disposable Postgres",
  () => {
    if (!database) return;
    const { db, pool } = database;
    const campaignIds: CampaignId[] = [];

    // A test that failed midway can't hold the deliver slot for the next.
    beforeEach(() =>
      pool.query(
        `update email_campaign_automation_work_units
          set status = 'dropped', claim_id = null, claim_expires_at = null, settled_at = now()
        where campaign_id = any($1) and status in ('planned', 'enqueued', 'claimed')`,
        [campaignIds]
      )
    );

    const seedDiscount = async () => {
      const discountId = storedDiscountIdSchema.make(crypto.randomUUID());
      await Effect.runPromise(
        db.insert(discounts).values({
          id: discountId,
          labels: { "cs-CZ": "Sleva na coworking", "en-US": "Cowork offer" },
          percentageBasisPoints: 2500,
        })
      );
      await Effect.runPromise(
        db
          .insert(discountProductTargets)
          .values({ discountId, productTarget: { kind: "cowork" } })
      );
      return discountId;
    };

    /** An active marketing automation whose version froze the offer email. */
    const seedOfferAutomation = async (
      policies: {
        readonly skipPassHolders?: true;
        readonly greeted?: true;
        readonly schedule?: true;
      } = {}
    ) => {
      const discountId = await seedDiscount();
      const published = await seedPublishedEmail(db, {
        title: "Synthetic cowork offer",
        document: offerEmail(
          discountId,
          policies.greeted ? { greeted: true } : {}
        ),
      });
      const seeded = await seedDeliverAutomation(db, {
        purpose: "marketing",
        flow:
          policies.skipPassHolders || policies.schedule
            ? decodeFlow({
                trigger: policies.schedule
                  ? {
                      _tag: "Schedule",
                      calendar: { weekdays: ["monday"], hours: [12] },
                    }
                  : { _tag: "AccountCreated" },
                steps: [
                  {
                    _tag: "Send",
                    id: "send",
                    ...(policies.skipPassHolders && { skipPassHolders: true }),
                  },
                ],
              })
            : sendOnlyFlow(),
        emailId: published.emailId,
        frozenEmailVersionId: published.versionId,
        activatedAt: startedAt.subtract({ hours: 48 }),
      });
      campaignIds.push(seeded.campaignId);
      return { ...seeded, discountId };
    };

    const consenting = async (...ids: readonly string[]) => {
      for (const id of ids) {
        await pool.query(
          `insert into customer_marketing_consents
           (dotypos_customer_id, document_hash, locale, granted_at)
         values ($1, 'hash', 'en-US', '2026-01-01T00:00:00Z')`,
          [id]
        );
      }
    };

    const seedRuns = (
      seeded: Awaited<ReturnType<typeof seedOfferAutomation>>,
      customers: readonly string[]
    ) =>
      seedSendReadyRuns(db, {
        ...seeded,
        runs: customers.map((customer) => ({
          customer: DotyposCustomerIdSchema.make(customer),
        })),
        at: startedAt,
      });

    /** Each issued code of the discount, by the customer it's restricted to. */
    const codesOf = async (discountId: StoredDiscountId) => {
      const { rows } = await pool.query<{
        customer: string;
        code: string;
        enabled: boolean;
        max_uses: number | null;
        max_uses_per_customer: number | null;
      }>(
        `select pcc.dotypos_customer_id as customer, p.code, p.enabled, c.max_uses, c.max_uses_per_customer
         from discount_codes c
         join promotion_codes p on p.id = c.promotion_code_id
         join promotion_code_customers pcc on pcc.promotion_code_id = p.id
        where c.discount_id = $1
        order by pcc.dotypos_customer_id`,
        [discountId]
      );
      return rows;
    };

    const runsOf = async (campaignId: CampaignId) => {
      const { rows } = await pool.query<{
        dotypos_customer_id: string;
        status: string;
        outcome: string | null;
        outcome_reason: string | null;
        events: string[];
        details: unknown[];
      }>(
        `select r.dotypos_customer_id, r.status, r.outcome, r.outcome_reason,
              coalesce(array_agg(e.kind order by e.sequence) filter (where e.kind is not null), '{}') as events,
              coalesce(array_agg(e.detail order by e.sequence) filter (where e.kind is not null), '{}') as details
         from email_campaign_automation_runs r
         left join email_campaign_automation_run_events e on e.run_id = r.id
        where r.campaign_id = $1
        group by r.id
        order by r.dotypos_customer_id`,
        [campaignId]
      );
      return rows;
    };

    const outcomesOf = (runs: Awaited<ReturnType<typeof runsOf>>) =>
      Object.fromEntries(
        runs.map((run) => [
          run.dotypos_customer_id,
          [run.status, run.outcome, run.outcome_reason],
        ])
      );

    const unitsOf = async (campaignId: CampaignId) => {
      const { rows } = await pool.query<{
        status: string;
        send_id: string | null;
        last_error_code: string | null;
      }>(
        "select status, send_id, last_error_code from email_campaign_automation_work_units where campaign_id = $1 order by created_at, id",
        [campaignId]
      );
      return rows;
    };

    const sendOf = async (campaignId: CampaignId) => {
      const {
        rows: [send],
      } = await pool.query<{ id: string; completed_at: Date | null }>(
        "select id, completed_at from email_campaign_sends where campaign_id = $1",
        [campaignId]
      );
      return requireValue(send);
    };

    /** The codes and value rows a campaign's sends wrote for the discount. */
    const preparationWrites = async (
      campaignId: CampaignId,
      discountId: StoredDiscountId
    ) => {
      const {
        rows: [row],
      } = await pool.query<{
        codes: number;
        preparations: number;
        snapshots: number;
        issuances: number;
      }>(
        `select (select count(*)::int from discount_codes where discount_id = $2) as codes,
              (select count(*)::int from email_preparations p
                 join email_campaign_sends s on s.id = p.send_id
                where s.campaign_id = $1) as preparations,
              (select count(*)::int from email_value_snapshots v
                 join email_preparations p on p.id = v.preparation_id
                 join email_campaign_sends s on s.id = p.send_id
                where s.campaign_id = $1) as snapshots,
              (select count(*)::int from email_discount_issuances i
                 join email_preparations p on p.id = i.preparation_id
                 join email_campaign_sends s on s.id = p.send_id
                where s.campaign_id = $1) as issuances`,
        [campaignId, discountId]
      );
      return requireValue(row);
    };

    test("issues each mailed recipient a single-use code after the delivery recheck, and the timeline names only the send", async () => {
      const first = customerId("first");
      const second = customerId("second");
      const withdrawn = customerId("withdrawn");
      const outside = customerId("outside");
      await consenting(first, second, outside);
      const engine = await makeDeliverEngine({
        database,
        customers: [
          deliverProfile(first),
          deliverProfile(second),
          deliverProfile(withdrawn),
          deliverProfile(outside, {
            email: resendSimulatorAddress("delivered"),
          }),
        ],
      });
      const seeded = await seedOfferAutomation();
      await seedRuns(seeded, [first, second, withdrawn, outside]);

      await engine.tick(startedAt);

      const runs = await runsOf(seeded.campaignId);
      expect(outcomesOf(runs)).toEqual({
        [first]: ["ended", "sent", null],
        [outside]: ["ended", "skipped", "outside-test-domain"],
        [second]: ["ended", "sent", null],
        [withdrawn]: ["ended", "skipped", "consent-withdrawn"],
      });
      const send = await sendOf(seeded.campaignId);
      for (const run of runs) {
        expect(run.details[0]).toEqual({ sendId: send.id });
      }
      // Only the two recipients the recheck kept got a code, one each.
      const codes = await codesOf(seeded.discountId);
      expect(codes.map(({ customer }) => customer)).toEqual([first, second]);
      expect(new Set(codes.map(({ code }) => code)).size).toBe(2);
      expect(codes).toEqual(
        codes.map((code) =>
          expect.objectContaining({
            ...code,
            enabled: true,
            max_uses: 1,
            max_uses_per_customer: 1,
          })
        )
      );
      const [request] = engine.resend.requests();
      expect(engine.resend.requests()).toHaveLength(1);
      expect(requireValue(request).to.toSorted()).toEqual(
        [testEmailAddress(first), testEmailAddress(second)].toSorted()
      );
      for (const { code } of codes) {
        expect(requireValue(request).payload).toContain(code);
      }
      expect(await unitsOf(seeded.campaignId)).toEqual([
        expect.objectContaining({ status: "done" }),
      ]);
    });

    test("a lost provider response replays the saved codes under the same key and issues none again", async () => {
      const id = customerId("replayed");
      await consenting(id);
      const engine = await makeDeliverEngine({
        database,
        customers: [deliverProfile(id)],
      });
      const seeded = await seedOfferAutomation();
      await seedRuns(seeded, [id]);
      engine.resend.respondWith(() => "accept-lost");

      await engine.tick(startedAt);

      expect(outcomesOf(await runsOf(seeded.campaignId))).toEqual({
        [id]: ["ended", "sent", null],
      });
      const requests = engine.resend.requests();
      expect(requests).toHaveLength(2);
      expect(new Set(requests.map(({ key }) => key)).size).toBe(1);
      expect(new Set(requests.map(({ payload }) => payload)).size).toBe(1);
      const codes = await codesOf(seeded.discountId);
      expect(codes).toHaveLength(1);
      expect(requireValue(requests[0]).payload).toContain(
        requireValue(codes[0]).code
      );
      expect(engine.resend.mailed()).toEqual([testEmailAddress(id)]);
    });

    test("a deleted discount fails its runs closed without a request", async () => {
      const id = customerId("deleted-discount");
      await consenting(id);
      const engine = await makeDeliverEngine({
        database,
        customers: [deliverProfile(id)],
      });
      const seeded = await seedOfferAutomation();
      await seedRuns(seeded, [id]);
      await pool.query(
        "delete from discount_product_targets where discount_id = $1",
        [seeded.discountId]
      );
      await pool.query("delete from discounts where id = $1", [
        seeded.discountId,
      ]);

      await engine.tick(startedAt);

      expect(outcomesOf(await runsOf(seeded.campaignId))).toEqual({
        [id]: ["ended", "failed", "discount-unavailable"],
      });
      expect(engine.resend.requests()).toHaveLength(0);
      const send = await sendOf(seeded.campaignId);
      expect(send.completed_at).not.toBeNull();
      const {
        rows: [recipient],
      } = await pool.query(
        "select status, failure_code from email_campaign_recipients where send_id = $1",
        [send.id]
      );
      expect(recipient).toEqual({
        status: "failed",
        failure_code: "discount-unavailable",
      });
      expect(await unitsOf(seeded.campaignId)).toEqual([
        { status: "done", send_id: send.id, last_error_code: null },
      ]);
    });

    test("a temporary issuance failure retries the unit, which issues the code once", async () => {
      const id = customerId("temporary");
      await consenting(id);
      const engine = await makeDeliverEngine({
        database,
        customers: [deliverProfile(id)],
      });
      const seeded = await seedOfferAutomation();
      await seedRuns(seeded, [id]);
      // The first code insert fails as a temporary database error; the
      // sequence isn't rolled back with it, so the retry succeeds.
      const fault = `refuse_first_code_${runKey}`;
      await pool.query(`create sequence ${fault}`);
      await pool.query(
        `create function ${fault}() returns trigger language plpgsql as $$
       begin
         if new.discount_id = '${seeded.discountId}' and nextval('${fault}') = 1 then
           raise exception 'synthetic issuance outage' using errcode = '40001';
         end if;
         return new;
       end $$`
      );
      await pool.query(
        `create trigger ${fault} before insert on discount_codes
         for each row execute function ${fault}()`
      );
      try {
        await engine.tick(startedAt);
      } finally {
        await pool.query(`drop trigger ${fault} on discount_codes`);
        await pool.query(`drop function ${fault}()`);
        await pool.query(`drop sequence ${fault}`);
      }

      // The submission stopped with the preparation open and the unit was
      // requeued; the redelivery prepared the recipient once and sent.
      expect(await unitsOf(seeded.campaignId)).toEqual([
        expect.objectContaining({
          status: "done",
          last_error_code: "preparation-unavailable",
        }),
      ]);
      expect(outcomesOf(await runsOf(seeded.campaignId))).toEqual({
        [id]: ["ended", "sent", null],
      });
      expect(
        await preparationWrites(seeded.campaignId, seeded.discountId)
      ).toEqual({ codes: 1, preparations: 1, snapshots: 1, issuances: 1 });
      expect(engine.resend.requests()).toHaveLength(1);
    });

    test("a recipient the first request may no longer mail is replanned: their code is released and the rest still go out", async () => {
      const kept = customerId("kept");
      const withdrawing = customerId("withdrawing");
      await consenting(kept, withdrawing);
      const engine = await makeDeliverEngine({
        database,
        customers: [deliverProfile(kept), deliverProfile(withdrawing)],
      });
      const seeded = await seedOfferAutomation();
      await seedRuns(seeded, [kept, withdrawing]);
      // Consent is withdrawn after the recheck and code issuance but before
      // the request's admission: the batch insert withdraws it.
      const trigger = `withdraw_${runKey.replaceAll("-", "_")}`;
      await pool.query(
        `create function ${trigger}() returns trigger language plpgsql as $$
       begin
         update customer_marketing_consents set withdrawn_at = now()
          where dotypos_customer_id = '${withdrawing}' and withdrawn_at is null;
         return new;
       end $$`
      );
      await pool.query(
        `create trigger ${trigger} after insert on email_campaign_delivery_batches
         for each row execute function ${trigger}()`
      );
      try {
        await engine.tick(startedAt);
      } finally {
        await pool.query(
          `drop trigger ${trigger} on email_campaign_delivery_batches`
        );
        await pool.query(`drop function ${trigger}()`);
      }

      expect(outcomesOf(await runsOf(seeded.campaignId))).toEqual({
        [kept]: ["ended", "sent", null],
        [withdrawing]: ["ended", "skipped", "consent-withdrawn"],
      });
      const send = await sendOf(seeded.campaignId);
      expect(send.completed_at).not.toBeNull();
      const { rows: batches } = await pool.query(
        "select batch_index, status, dotypos_customer_ids from email_campaign_delivery_batches where send_id = $1 order by batch_index",
        [send.id]
      );
      // The replan dropped the unrequested batch 0, so its key was never
      // used and the next batch takes the same index.
      expect(batches).toEqual([
        { batch_index: 0, status: "accepted", dotypos_customer_ids: [kept] },
      ]);
      const codes = await codesOf(seeded.discountId);
      expect(codes).toEqual([
        expect.objectContaining({ customer: kept, enabled: true }),
        expect.objectContaining({ customer: withdrawing, enabled: false }),
      ]);
      // The replanned batch re-rendered the saved code; none was issued again.
      const [request] = engine.resend.requests();
      expect(engine.resend.requests()).toHaveLength(1);
      expect(requireValue(request).to).toEqual([testEmailAddress(kept)]);
      expect(requireValue(request).payload).toContain(
        requireValue(codes[0]).code
      );
    });

    test("skipping pass holders composes with codes: a holder's code is released, others are mailed theirs", async () => {
      const holder = customerId("holder");
      const other = customerId("other");
      await consenting(holder, other);
      const account = customerAccountIdSchema.make(crypto.randomUUID());
      await pool.query(
        "insert into customer_accounts (id, dotypos_customer_id) values ($1, $2)",
        [account, holder]
      );
      await pool.query(
        `insert into auth."user" (id, name, email, email_verified)
       values ($1, 'Synthetic holder', $2, true)`,
        [account, testEmailAddress(holder)]
      );
      const passId = orderIdSchema.make(crypto.randomUUID());
      await pool.query(
        `insert into orders
         (id, kind, dotypos_customer_id, payment_state, fulfillment_state, fulfilled_at)
       values ($1, 'pass-purchase', 'historical-billing-id', 'complimentary', 'fulfilled', now())`,
        [passId]
      );
      await pool.query(
        `insert into pass_purchases
         (id, buyer_account_id, holder_account_id, product, tier, entry_count,
          unlimited_coffee, status, valid_from, valid_until, quote, locale, created_at)
       values ($1, $2, $2, 'unlimited', 'open-space', null, false, 'active',
          '2026-09-25', '2026-11-25', '{}', 'en-US', now())`,
        [passId, account]
      );
      const engine = await makeDeliverEngine({
        database,
        customers: [deliverProfile(holder), deliverProfile(other)],
      });
      const seeded = await seedOfferAutomation({ skipPassHolders: true });
      await seedRuns(seeded, [holder, other]);

      await engine.tick(startedAt);

      expect(outcomesOf(await runsOf(seeded.campaignId))).toEqual({
        [holder]: ["ended", "skipped", "pass-holder"],
        [other]: ["ended", "sent", null],
      });
      // Pass-holder sends plan one run per unit.
      expect(await unitsOf(seeded.campaignId)).toHaveLength(2);
      const codes = await codesOf(seeded.discountId);
      expect(codes).toEqual([
        expect.objectContaining({ customer: holder, enabled: false }),
        expect.objectContaining({ customer: other, enabled: true }),
      ]);
      expect(engine.resend.mailed()).toEqual([testEmailAddress(other)]);
      const otherRequest = engine.resend
        .requests()
        .find(({ to }) => to.includes(testEmailAddress(other)));
      expect(requireValue(otherRequest).payload).toContain(
        requireValue(codes[1]).code
      );
    });

    describe.each([
      { send: "ordinary", policies: {} },
      { send: "pass-holder", policies: { skipPassHolders: true } },
    ] as const)("$send send to a shared address", ({ send, policies }) => {
      test.each([
        { moment: "while the unit waits for its retry", retried: true },
        { moment: "just before the request", retried: false },
      ])(
        "consent the other customer withdraws $moment stops the email",
        async ({ retried }) => {
          const label = `${send}-${retried ? "retried" : "requested"}`;
          const [one, other] = [`${label}-a`, `${label}-b`].map(customerId);
          const mailed = requireValue(one);
          const sharer = requireValue(other);
          await consenting(mailed, sharer);
          const email = testEmailAddress(`${label}-shared`);
          const engine = await makeDeliverEngine({
            database,
            customers: [
              deliverProfile(mailed, { email }),
              deliverProfile(sharer, { email }),
            ],
          });
          const seeded = await seedOfferAutomation({
            ...policies,
            schedule: true,
          });
          await pool.query(
            `insert into email_campaign_automation_schedule_fires
             (campaign_id, fire_at, version_id, status, chunks_total, chunks_done, created_at, settled_at)
           values ($1, $2, $3, 'entered', 1, 1, $2, $2)`,
            [seeded.campaignId, startedAt.toString(), seeded.versionId]
          );
          await seedSendReadyRuns(db, {
            ...seeded,
            runs: [mailed, sharer].map((customer) => ({
              customer,
              triggerKind: "schedule" as const,
            })),
            at: startedAt,
          });
          await Effect.runPromise(
            Effect.flatMap(WorkspaceDatabase, ({ transaction }) =>
              transaction(
                fireAddressesOf({
                  campaignId: seeded.campaignId,
                  fireAt: startedAt,
                  emails: new Map([
                    [mailed, email],
                    [sharer, email],
                  ]),
                }).pipe(
                  Effect.flatMap((addresses) =>
                    recordFireAddresses(seeded.campaignId, addresses)
                  )
                )
              )
            ).pipe(Effect.provide(database.layer))
          );
          // Whoever isn't being mailed withdraws: at the requeue after the
          // first code insert failed, or at the batch insert.
          const key = `sharer_${label}_${runKey}`.replaceAll("-", "_");
          const [table, event, when] = retried
            ? [
                "email_campaign_automation_work_units",
                "update",
                "new.last_error_code = 'preparation-unavailable'",
              ]
            : ["email_campaign_delivery_batches", "insert", "true"];
          await pool.query(`create sequence ${key}`);
          await pool.query(
            `create function ${key}_fail() returns trigger language plpgsql as $$
           begin
             if ${retried} and nextval('${key}') = 1 then
               raise exception 'synthetic issuance outage' using errcode = '40001';
             end if;
             return new;
           end $$`
          );
          await pool.query(
            `create function ${key}_withdraw() returns trigger language plpgsql as $$
           begin
             if ${when} then
               update customer_marketing_consents set withdrawn_at = now()
                where dotypos_customer_id in ('${mailed}', '${sharer}')
                  and withdrawn_at is null
                  and dotypos_customer_id not in (
                    select dotypos_customer_id from email_campaign_automation_runs
                     where campaign_id = '${seeded.campaignId}' and status = 'sending');
             end if;
             return new;
           end $$`
          );
          await pool.query(
            `create trigger ${key}_fail before insert on discount_codes
           for each row execute function ${key}_fail()`
          );
          await pool.query(
            `create trigger ${key}_withdraw after ${event} on ${table}
           for each row execute function ${key}_withdraw()`
          );
          try {
            await engine.tick(startedAt);
          } finally {
            await pool.query(`drop trigger ${key}_fail on discount_codes`);
            await pool.query(`drop trigger ${key}_withdraw on ${table}`);
            await pool.query(`drop function ${key}_fail()`);
            await pool.query(`drop function ${key}_withdraw()`);
            await pool.query(`drop sequence ${key}`);
          }

          expect(engine.resend.mailed()).toEqual([]);
          expect(
            Object.values(outcomesOf(await runsOf(seeded.campaignId)))
          ).toContainEqual(["ended", "skipped", "consent-withdrawn"]);
          expect(
            (await codesOf(seeded.discountId)).filter(({ enabled }) => enabled)
          ).toEqual([]);
        }
      );
    });

    test("a unit of recipients with linked accounts prepares and requests them in one batch", async () => {
      const ids = ["linked-a", "linked-b", "linked-c"].map(customerId);
      await consenting(...ids);
      for (const id of ids) {
        const account = customerAccountIdSchema.make(crypto.randomUUID());
        await pool.query(
          "insert into customer_accounts (id, dotypos_customer_id) values ($1, $2)",
          [account, id]
        );
        await pool.query(
          `insert into auth."user" (id, name, email, email_verified)
         values ($1, 'Synthetic member', $2, true)`,
          [account, testEmailAddress(id)]
        );
      }
      const engine = await makeDeliverEngine({
        database,
        customers: ids.map((id) => deliverProfile(id)),
      });
      const seeded = await seedOfferAutomation();
      await seedRuns(seeded, ids);

      await engine.tick(startedAt);

      expect(outcomesOf(await runsOf(seeded.campaignId))).toEqual(
        Object.fromEntries(ids.map((id) => [id, ["ended", "sent", null]]))
      );
      expect(await codesOf(seeded.discountId)).toHaveLength(ids.length);
      expect(engine.resend.requests()).toHaveLength(1);
      expect(await unitsOf(seeded.campaignId)).toEqual([
        expect.objectContaining({ status: "done", last_error_code: null }),
      ]);
    });

    test("a unit that stops after a replan delivers the rest on redelivery without issuing again", async () => {
      const kept = customerId("resumed");
      const withdrawing = customerId("resumed-withdrawing");
      await consenting(kept, withdrawing);
      const engine = await makeDeliverEngine({
        database,
        customers: [deliverProfile(kept), deliverProfile(withdrawing)],
      });
      const seeded = await seedOfferAutomation();
      await seedRuns(seeded, [kept, withdrawing]);
      // The first batch insert withdraws one recipient's consent, so its
      // request replans; the next batch insert fails once, stopping the
      // submission after the replan.
      const fault = `replan_stop_${runKey.replaceAll("-", "_")}`;
      await pool.query(`create sequence ${fault}`);
      await pool.query(
        `create function ${fault}() returns trigger language plpgsql as $$
       declare
         attempt bigint := nextval('${fault}');
       begin
         if attempt = 1 then
           update customer_marketing_consents set withdrawn_at = now()
            where dotypos_customer_id = '${withdrawing}' and withdrawn_at is null;
         elsif attempt = 2 then
           raise exception 'synthetic stop after replan';
         end if;
         return new;
       end $$`
      );
      await pool.query(
        `create trigger ${fault} after insert on email_campaign_delivery_batches
         for each row execute function ${fault}()`
      );
      try {
        await engine.tick(startedAt);
        await engine.tick(startedAt.add({ minutes: 5 }));
      } finally {
        await pool.query(
          `drop trigger ${fault} on email_campaign_delivery_batches`
        );
        await pool.query(`drop function ${fault}()`);
        await pool.query(`drop sequence ${fault}`);
      }

      expect(outcomesOf(await runsOf(seeded.campaignId))).toEqual({
        [kept]: ["ended", "sent", null],
        [withdrawing]: ["ended", "skipped", "consent-withdrawn"],
      });
      expect(await unitsOf(seeded.campaignId)).toEqual([
        expect.objectContaining({
          status: "done",
          last_error_code: "database",
        }),
      ]);
      const codes = await codesOf(seeded.discountId);
      expect(codes).toEqual([
        expect.objectContaining({ customer: kept, enabled: true }),
        expect.objectContaining({ customer: withdrawing, enabled: false }),
      ]);
      const requests = engine.resend.requests();
      expect(requests).toHaveLength(1);
      expect(requireValue(requests[0]).to).toEqual([testEmailAddress(kept)]);
      expect(requireValue(requests[0]).payload).toContain(
        requireValue(codes[0]).code
      );
    });

    test("an email that shows customer values beside a code fails its runs closed and issues nothing", async () => {
      const id = customerId("greeted");
      await consenting(id);
      const engine = await makeDeliverEngine({
        database,
        customers: [deliverProfile(id)],
      });
      const seeded = await seedOfferAutomation({ greeted: true });
      await seedRuns(seeded, [id]);

      await engine.tick(startedAt);

      expect(outcomesOf(await runsOf(seeded.campaignId))).toEqual({
        [id]: ["ended", "failed", "evaluation-unavailable"],
      });
      expect(engine.resend.requests()).toHaveLength(0);
      expect(
        await preparationWrites(seeded.campaignId, seeded.discountId)
      ).toEqual({ codes: 0, preparations: 0, snapshots: 0, issuances: 0 });
    });
  }
);
