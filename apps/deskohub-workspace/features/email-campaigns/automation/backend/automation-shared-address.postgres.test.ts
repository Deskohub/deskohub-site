import "@/shared/testing/workspace-test-env";

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { randomBytes } from "node:crypto";
import { type DotyposCustomerId, DotyposRejected } from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { Effect } from "effect";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import { createWorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import type { CampaignId } from "../../campaign-identifiers";
import { makeAutomationDryRunner } from "./automation-dry-run.test-utils";
import { makeAutomationEngineScenario } from "./automation-engine-scenario.test-utils";
import { automationFlowFixture } from "./automation-lifecycle.test-utils";

/**
 * A schedule's pool is every consenting customer, so the suite runs on a
 * database of its own.
 */
const database = await createWorkspacePostgresSuiteDatabase(
  "automation_shared_address"
);
afterAll(() => database?.close());

describe.skipIf(!database)(
  "customers sharing one email address in a schedule fire",
  async () => {
    if (!database) return;
    const { pool } = database;
    /** Tuesday 13 October 2026, 08:00 in Prague. */
    const start = Temporal.Instant.from("2026-10-13T06:00:00Z");
    /** Mondays at 10:00 in Prague. */
    const firstFire = Temporal.Instant.from("2026-10-19T08:00:00Z");
    const secondFire = Temporal.Instant.from("2026-10-26T09:00:00Z");

    type SendPolicies = {
      readonly skipPassHolders?: true;
      readonly oncePerCustomer?: true;
      readonly oneOffCampaignGap?: { readonly days: number };
    };
    const weeklyFlow = (policies: SendPolicies = {}) =>
      automationFlowFixture({
        trigger: {
          _tag: "Schedule",
          calendar: { weekdays: ["monday"], hours: [10] },
        },
        steps: [{ _tag: "Send", id: "send", ...policies }],
      });

    const scenario = await makeAutomationEngineScenario({
      database,
      now: start,
      // Room for every chunk of a 230-customer fire at once.
      limits: { total: 5, deliver: 2 },
    });
    const { fixtures, kit, read } = scenario;
    const dryRunner = makeAutomationDryRunner({
      database,
      dotypos: scenario.dotypos.layer,
    });
    const shared = testEmailAddress("shared-mailbox");

    let mailedBefore = 0;
    const mailedTo = (email: string) =>
      scenario.resend
        .mailed()
        .slice(mailedBefore)
        .filter((to) => to.toLowerCase() === email.toLowerCase()).length;

    beforeEach(async () => {
      await scenario.prepare(start);
      mailedBefore = scenario.resend.mailed().length;
    });
    afterEach(async () => {
      scenario.resend.respondWith(() => "accept");
      for (const campaignId of kit.campaignIds) {
        await scenario.lifecycle(
          (lifecycle) => lifecycle.archive(campaignId),
          start.add({ hours: 60 * 24 })
        );
      }
      await pool.query(
        "update customer_marketing_consents set withdrawn_at = $1 where withdrawn_at is null",
        [start.toString()]
      );
      scenario.dotypos.setCustomers([]);
    });
    afterAll(() => scenario.cleanup());

    const activate = async (policies?: SendPolicies) =>
      (await kit.seedActive(weeklyFlow(policies), { at: start })).campaignId;

    const withdrawConsent = (customer: DotyposCustomerId) =>
      pool.query(
        "update customer_marketing_consents set withdrawn_at = $2 where dotypos_customer_id = $1",
        [customer, firstFire.toString()]
      );

    /** Runs the engine from `fireAt` until its deferred sends were rechecked. */
    const runFire = (fireAt: Temporal.Instant) =>
      scenario.runUntil({
        from: fireAt,
        until: fireAt.add({ hours: 2 }),
        sameInstant: true,
      });

    const endings = async (campaignId: CampaignId) =>
      new Map(
        (await read.runs(campaignId)).map((run) => [
          run.dotypos_customer_id,
          [run.outcome, run.outcome_reason],
        ])
      );

    /** The addresses the campaign's fires still remember. */
    const fireAddresses = async (campaignId: CampaignId) =>
      (
        await pool.query<{ dotypos_customer_id: string; address_key: string }>(
          "select * from email_campaign_automation_fire_addresses where campaign_id = $1 order by dotypos_customer_id",
          [campaignId]
        )
      ).rows;

    /** Runs a dry run at `at`: its counts and its rows by customer. */
    const dryRun = async (campaignId: CampaignId, at: Temporal.Instant) => {
      await pool.query(
        "update email_campaign_automation_previews set status = 'superseded' where campaign_id = $1",
        [campaignId]
      );
      const { previewId } = await dryRunner.start(campaignId, at);
      await scenario.runUntil({ from: at, until: at, sameInstant: true });
      const { rows: previews } = await pool.query(
        "select status, counts, units_total from email_campaign_automation_previews where id = $1",
        [previewId]
      );
      const { rows } = await pool.query(
        "select dotypos_customer_id, outcome, skip_reason, send_at from email_campaign_automation_preview_rows where preview_id = $1",
        [previewId]
      );
      return {
        ...previews[0],
        rows: new Map(rows.map((row) => [row.dotypos_customer_id, row])),
      };
    };

    /** `first` and `last` share an address, `between` others apart in id order. */
    const addCustomersApart = async (group: string, between: number) => {
      const first = await fixtures.addCustomer(`${group}-a`, { email: shared });
      for (let index = 0; index < between; index += 1) {
        await fixtures.addCustomer(
          `${group}-m-${String(index).padStart(3, "0")}`
        );
      }
      const last = await fixtures.addCustomer(`${group}-z`, { email: shared });
      return { first, last };
    };

    const unitOf = async (campaignId: CampaignId, customer: string) =>
      requireValue(
        requireValue(
          (await read.runs(campaignId)).find(
            (run) => run.dotypos_customer_id === customer
          )
        ).work_unit_id
      );

    test("different chunks send the address one email, as the dry run counts", async () => {
      // The pool is chunked in id order, 100 customers at most.
      const first = await fixtures.addCustomer("a-first", { email: shared });
      const others: DotyposCustomerId[] = [];
      for (let index = 0; index < 128; index += 1) {
        others.push(
          await fixtures.addCustomer(`m-${String(index).padStart(3, "0")}`)
        );
      }
      const last = await fixtures.addCustomer("z-last", {
        email: shared.toUpperCase(),
      });
      const campaignId = await activate();

      await pool.query(
        "update email_campaign_automation_previews set status = 'superseded' where campaign_id = $1",
        [campaignId]
      );
      const { previewId } = await dryRunner.start(campaignId, start);
      await scenario.runUntil({ from: start, until: start, sameInstant: true });
      const { rows: previews } = await pool.query(
        "select status, counts, units_total from email_campaign_automation_previews where id = $1",
        [previewId]
      );
      expect(previews[0].units_total).toBeGreaterThan(1);
      expect(previews[0]).toMatchObject({
        status: "completed",
        counts: { "would-send": 129, skipped: 1, "not-in-audience": 0 },
      });

      await runFire(firstFire);

      expect(mailedTo(shared)).toBe(1);
      expect(scenario.resend.mailed().length - mailedBefore).toBe(129);
      const ended = await endings(campaignId);
      expect(ended.size).toBe(130);
      expect([ended.get(first), ended.get(last)]).toContainEqual([
        "sent",
        null,
      ]);
      expect([ended.get(first), ended.get(last)]).toContainEqual([
        "skipped",
        "already-sent-once",
      ]);
      expect(others.every((id) => ended.get(id)?.[0] === "sent")).toBe(true);
    });

    test("each fire sends the address its own email, and an ended fire forgets it", async () => {
      await fixtures.addCustomer("weekly-a", { email: shared });
      await fixtures.addCustomer("weekly-b", { email: shared });
      const campaignId = await activate();

      await scenario.tick(firstFire);
      // The other customer still waits, so the fire remembers both.
      const addresses = await fireAddresses(campaignId);
      expect(addresses).toHaveLength(2);
      expect(new Set(addresses.map((row) => row.address_key)).size).toBe(1);
      expect(JSON.stringify(addresses)).not.toContain(shared);
      await runFire(firstFire.add({ minutes: 15 }));
      expect(mailedTo(shared)).toBe(1);
      await scenario.tick(firstFire.add({ hours: 3 }));
      expect(await fireAddresses(campaignId)).toEqual([]);

      await runFire(secondFire);
      expect(mailedTo(shared)).toBe(2);
    });

    test("a refused email leaves the address to the other customer", async () => {
      const customers = [
        await fixtures.addCustomer("refused-a", { email: shared }),
        await fixtures.addCustomer("refused-b", { email: shared }),
      ];
      const campaignId = await activate();
      scenario.resend.respondWith(() => "refuse");
      await scenario.tick(firstFire);
      expect(mailedTo(shared)).toBe(0);
      scenario.resend.respondWith(() => "accept");

      await runFire(firstFire.add({ minutes: 15 }));

      expect(mailedTo(shared)).toBe(1);
      const ended = await endings(campaignId);
      expect(
        customers.map((id) => requireValue(ended.get(id))[0]).toSorted()
      ).toEqual(["failed", "sent"]);
    });

    test("an email that may have gone out keeps the address from the other customer", async () => {
      await fixtures.addCustomer("lost-a", { email: shared });
      await fixtures.addCustomer("lost-b", { email: shared });
      const campaignId = await activate();
      scenario.resend.respondWith(() => "accept-hang");
      await scenario.killDuringRequest(firstFire);
      scenario.resend.respondWith(() => "accept");

      await runFire(firstFire.add({ minutes: 1 }));

      expect(mailedTo(shared)).toBe(1);
      expect([...(await endings(campaignId)).values()].toSorted()).toEqual([
        ["sent", null],
        ["skipped", "already-sent-once"],
      ]);
    });

    test("consent withdrawn by one customer after the fire closes the address for the fire", async () => {
      const withdrawn = await fixtures.addCustomer("withdrawn-a", {
        email: shared,
      });
      const consenting = await fixtures.addCustomer("withdrawn-b", {
        email: shared,
      });
      const campaignId = await activate();
      await scenario.planUntilQueued(firstFire, "deliver");
      await withdrawConsent(withdrawn);

      await runFire(firstFire);

      expect(mailedTo(shared)).toBe(0);
      const ended = await endings(campaignId);
      expect(ended.get(withdrawn)).toEqual(["skipped", "consent-withdrawn"]);
      expect(ended.get(consenting)).toEqual(["skipped", "consent-withdrawn"]);
    });

    test("deliver units sending to the address at once send it one email", async () => {
      await fixtures.addCustomer("raced-a", { email: shared });
      await fixtures.addCustomer("raced-b", { email: shared });
      // Skipping pass holders plans one deliver unit per run.
      const campaignId = await activate({ skipPassHolders: true });
      await scenario.planUntilQueued(firstFire, "deliver");
      const units = (await read.units(campaignId)).filter(
        (unit) => unit.kind === "deliver"
      );
      expect(units).toHaveLength(2);
      const reads = units.map(() => scenario.dotypos.gate("getCustomersByIds"));
      const deliveries = units.map((unit) =>
        scenario.start(unit.id, firstFire)
      );
      await Promise.all(reads.map(({ reached }) => reached));
      for (const { release } of reads) release();
      await Promise.all(deliveries.map(({ done }) => done));

      await runFire(firstFire);

      expect(mailedTo(shared)).toBe(1);
      expect([...(await endings(campaignId)).values()].toSorted()).toEqual([
        ["sent", null],
        ["skipped", "already-sent-once"],
      ]);
    });

    test("a pass holder's skip leaves the address to the other customer", async () => {
      const holder = await fixtures.addCustomer("holder-a", { email: shared });
      const other = await fixtures.addCustomer("holder-b", { email: shared });
      await fixtures.holdPass({
        customer: holder,
        kind: "unlimited",
        validFrom: "2026-10-01",
        validUntil: "2026-10-31",
      });
      const campaignId = await activate({ skipPassHolders: true });
      await scenario.planUntilQueued(firstFire, "deliver");
      const holderRun = (await read.runs(campaignId)).find(
        (run) => run.dotypos_customer_id === holder
      );
      await scenario.process(requireValue(holderRun).work_unit_id, firstFire);

      await runFire(firstFire);

      expect(mailedTo(shared)).toBe(1);
      const ended = await endings(campaignId);
      expect(ended.get(holder)).toEqual(["skipped", "pass-holder"]);
      expect(ended.get(other)).toEqual(["sent", null]);
    });

    test("consent withdrawn in one of 230 customers' groups stops the group that delivers first", async () => {
      const { first, last } = await addCustomersApart("withdrawn-apart", 228);
      const campaignId = await activate();
      // Entering the chunks in order keeps the two in different units.
      await scenario.plan(firstFire);
      const chunks = (await read.units(campaignId))
        .filter((unit) => unit.kind === "fire-chunk")
        .toSorted((a, b) => a.key.localeCompare(b.key));
      for (const chunk of chunks) await scenario.process(chunk.id, firstFire);
      await scenario.planUntilQueued(firstFire, "deliver");
      const consentingUnit = await unitOf(campaignId, last);
      expect(await unitOf(campaignId, first)).not.toBe(consentingUnit);
      await withdrawConsent(first);
      await scenario.process(consentingUnit, firstFire);

      await runFire(firstFire);

      expect(mailedTo(shared)).toBe(0);
      expect(scenario.resend.mailed().length - mailedBefore).toBe(228);
      const ended = await endings(campaignId);
      expect(ended.get(first)).toEqual(["skipped", "consent-withdrawn"]);
      expect(ended.get(last)).toEqual(["skipped", "consent-withdrawn"]);
    });

    test("consent withdrawn before the customer's group entered closes the address", async () => {
      const withdrawn = await fixtures.addCustomer("early-a", {
        email: shared,
      });
      const consenting = await fixtures.addCustomer("early-b", {
        email: shared,
      });
      const campaignId = await activate();
      await scenario.planUntilQueued(firstFire, "fire-chunk");
      await withdrawConsent(withdrawn);

      await runFire(firstFire);

      expect(mailedTo(shared)).toBe(0);
      expect((await endings(campaignId)).get(consenting)).toEqual([
        "skipped",
        "consent-withdrawn",
      ]);
    });

    test("consent withdrawn before the request stops an email to the shared address", async () => {
      const withdrawn = await fixtures.addCustomer("late-a", { email: shared });
      const consenting = await fixtures.addCustomer("late-b", {
        email: shared,
      });
      const campaignId = await activate({ skipPassHolders: true });
      await scenario.planUntilQueued(firstFire, "deliver");
      const fetched = scenario.dotypos.gate("getCustomersByIds");
      const guarded = scenario.dotypos.gate("getCustomersByIds");
      const delivery = scenario.start(
        await unitOf(campaignId, consenting),
        firstFire
      );
      await fetched.reached;
      fetched.release();
      // The guard's profile read: the send is persisted, not yet requested.
      await guarded.reached;
      await withdrawConsent(withdrawn);
      guarded.release();
      await delivery.done;

      await runFire(firstFire);

      expect(mailedTo(shared)).toBe(0);
      expect((await endings(campaignId)).get(consenting)).toEqual([
        "skipped",
        "consent-withdrawn",
      ]);
    });

    test("a once-per-customer email reaches a shared address once over two fires", async () => {
      await fixtures.addCustomer("once-a", { email: shared });
      await fixtures.addCustomer("once-b", { email: shared });
      const campaignId = await activate({ oncePerCustomer: true });

      await runFire(firstFire);
      expect(mailedTo(shared)).toBe(1);
      const preview = await dryRun(campaignId, firstFire.add({ hours: 3 }));
      expect(preview).toMatchObject({
        status: "completed",
        counts: { "would-send": 0, skipped: 2 },
      });
      await runFire(secondFire);

      expect(mailedTo(shared)).toBe(1);
    });

    test("a one-off campaign email holds the gap for everyone sharing the address", async () => {
      const { first, last } = await addCustomersApart("gap", 128);
      await fixtures.deliverOneOffCampaign({
        customer: first,
        at: firstFire.subtract({ hours: 24 }),
      });
      const campaignId = await activate({ oneOffCampaignGap: { days: 14 } });
      const preview = await dryRun(
        campaignId,
        firstFire.subtract({ hours: 1 })
      );
      expect(preview).toMatchObject({
        status: "completed",
        counts: { "would-send": 129, skipped: 1 },
      });
      const sendAt = [first, last].flatMap(
        (id) => requireValue(preview.rows.get(id)).send_at ?? []
      );
      expect(sendAt).toHaveLength(1);
      expect(
        new Date(sendAt[0]).getTime() - firstFire.epochMilliseconds
      ).toBeGreaterThan(12 * 24 * 3_600_000);

      await runFire(firstFire);

      expect(mailedTo(shared)).toBe(0);
      expect(scenario.resend.mailed().length - mailedBefore).toBe(128);
      const deferrals = (await read.runs(campaignId)).filter(
        (run) => run.status === "active"
      );
      expect(
        deferrals.map((run) => run.dotypos_customer_id).toSorted()
      ).toEqual([first, last].toSorted());
    });

    test("no group is mailed before the whole fire has entered", async () => {
      await addCustomersApart("entering", 128);
      const campaignId = await activate();
      await scenario.plan(firstFire);
      const [chunk, ...others] = (await read.units(campaignId)).filter(
        (unit) => unit.kind === "fire-chunk"
      );
      expect(others.length).toBeGreaterThan(0);
      await scenario.process(requireValue(chunk).id, firstFire);
      await scenario.plan(firstFire);

      const delivering = async () =>
        (await read.units(campaignId)).filter((unit) => unit.kind === "deliver")
          .length;
      expect(await read.runs(campaignId)).not.toHaveLength(0);
      expect(await delivering()).toBe(0);

      for (const unit of others) await scenario.process(unit.id, firstFire);
      expect(await delivering()).toBeGreaterThan(0);
      await runFire(firstFire);
      expect(mailedTo(shared)).toBe(1);
    });

    /** `secrets` with a new signing secret before them. */
    const rotated = (secrets: string) =>
      `2:${randomBytes(32).toString("base64url")},${secrets}`;

    /** Dotypos can't answer a read that asks for `customer` until restored. */
    const failReadsOf = (customer: DotyposCustomerId) => {
      scenario.dotypos.onRequest(({ ids }) =>
        ids?.includes(customer)
          ? Effect.fail(
              new DotyposRejected({
                operation: "getCustomersByIds",
                request: "customers.page",
                reason: "invalid-response",
              })
            )
          : Effect.void
      );
      return () => scenario.dotypos.onRequest(undefined);
    };

    const fireOf = async (campaignId: CampaignId) => {
      const { rows } = await pool.query<{
        status: string;
        chunks_done: number;
        chunks_total: number;
      }>(
        "select status, chunks_done, chunks_total from email_campaign_automation_schedule_fires where campaign_id = $1",
        [campaignId]
      );
      return requireValue(rows[0]);
    };

    test("a group that can't be read holds the others' emails for an hour at most", async () => {
      const { last } = await addCustomersApart("unreadable", 128);
      const campaignId = await activate();
      const restore = failReadsOf(last);
      try {
        await scenario.runUntil({
          from: firstFire,
          until: firstFire.add({ minutes: 45 }),
          onTicks: true,
        });
        expect(scenario.resend.mailed().length - mailedBefore).toBe(0);
        await scenario.runUntil({
          from: firstFire.add({ hours: 1 }),
          until: firstFire.add({ hours: 2 }),
          onTicks: true,
        });
      } finally {
        restore();
      }

      expect(scenario.resend.mailed().length - mailedBefore).toBe(100);
      expect(await fireOf(campaignId)).toEqual({
        status: "entering",
        chunks_done: 1,
        chunks_total: 2,
      });
    });

    test("a group that enters late doesn't mail an address the others already mailed", async () => {
      const { first, last } = await addCustomersApart("late-group", 128);
      const campaignId = await activate();
      const restore = failReadsOf(last);
      try {
        await scenario.runUntil({
          from: firstFire,
          until: firstFire.add({ hours: 2 }),
          onTicks: true,
        });
      } finally {
        restore();
      }
      expect(mailedTo(shared)).toBe(1);

      await runFire(firstFire.add({ hours: 3 }));

      expect((await fireOf(campaignId)).status).toBe("entered");
      expect(mailedTo(shared)).toBe(1);
      expect(scenario.resend.mailed().length - mailedBefore).toBe(129);
      const ended = await endings(campaignId);
      expect(ended.get(first)).toEqual(["sent", null]);
      expect(ended.get(last)).toEqual(["skipped", "already-sent-once"]);
      await scenario.tick(firstFire.add({ hours: 6 }));
      expect(await fireAddresses(campaignId)).toEqual([]);
    });

    test("a consent withdrawn before the request is found when the secret was rotated between the two entering", async () => {
      const withdrawn = await fixtures.addCustomer("rotated-group-a", {
        email: shared,
      });
      const consenting = await fixtures.addCustomer("rotated-group-b", {
        email: shared,
      });
      const campaignId = await activate({ skipPassHolders: true });
      await scenario.planUntilQueued(firstFire, "deliver");
      // Its delivery stores it again, under the new secret.
      await pool.query(
        "delete from email_campaign_automation_fire_addresses where dotypos_customer_id = $1",
        [consenting]
      );
      const secrets = requireValue(process.env.BETTER_AUTH_SECRETS);
      process.env.BETTER_AUTH_SECRETS = rotated(secrets);
      try {
        const fetched = scenario.dotypos.gate("getCustomersByIds");
        const guarded = scenario.dotypos.gate("getCustomersByIds");
        const delivery = scenario.start(
          await unitOf(campaignId, consenting),
          firstFire
        );
        await fetched.reached;
        fetched.release();
        await guarded.reached;
        await withdrawConsent(withdrawn);
        guarded.release();
        await delivery.done;
      } finally {
        process.env.BETTER_AUTH_SECRETS = secrets;
      }

      expect(mailedTo(shared)).toBe(0);
      expect((await endings(campaignId)).get(consenting)).toEqual([
        "skipped",
        "consent-withdrawn",
      ]);
    });

    test("a deployment without the new secret finds an address the new one already mailed", async () => {
      const first = await fixtures.addCustomer("deployed-a", { email: shared });
      const second = await fixtures.addCustomer("deployed-b", {
        email: shared,
      });
      const campaignId = await activate({ skipPassHolders: true });
      await scenario.planUntilQueued(firstFire, "deliver");
      const secrets = requireValue(process.env.BETTER_AUTH_SECRETS);
      process.env.BETTER_AUTH_SECRETS = rotated(secrets);
      try {
        await scenario.process(await unitOf(campaignId, first), firstFire);
      } finally {
        process.env.BETTER_AUTH_SECRETS = secrets;
      }
      expect(mailedTo(shared)).toBe(1);

      await scenario.process(await unitOf(campaignId, second), firstFire);

      expect(mailedTo(shared)).toBe(1);
      expect((await endings(campaignId)).get(second)).toEqual([
        "skipped",
        "already-sent-once",
      ]);
    });

    test("a withdrawn customer who enters late after a rotation stops an email not yet requested", async () => {
      const { last } = await addCustomersApart("rotated-late", 128);
      const campaignId = await activate({ skipPassHolders: true });
      const restore = failReadsOf(last);
      const lateFire = firstFire.add({ hours: 1 });
      try {
        await scenario.plan(firstFire);
        for (const unit of await read.units(campaignId))
          await scenario.process(unit.id, firstFire);
        await scenario.planUntilQueued(lateFire, "deliver");
      } finally {
        restore();
      }
      const units = await read.units(campaignId);
      const queued = requireValue(
        units.find(
          (unit) => unit.kind === "deliver" && unit.status === "enqueued"
        )
      );
      const chunk = requireValue(
        units.find(
          (unit) => unit.kind === "fire-chunk" && unit.status !== "done"
        )
      );
      const mailed = requireValue(
        (await read.runs(campaignId)).find(
          (run) => run.work_unit_id === queued.id
        )
      ).dotypos_customer_id;
      // The late customer shares the address of the email being sent.
      const { customers } = scenario.dotypos;
      const { email } = requireValue(customers.get(mailed));
      customers.set(last, { ...requireValue(customers.get(last)), email });

      const fetched = scenario.dotypos.gate("getCustomersByIds");
      const guarded = scenario.dotypos.gate("getCustomersByIds");
      const delivery = scenario.start(queued.id, lateFire);
      await fetched.reached;
      fetched.release();
      await guarded.reached;
      await withdrawConsent(last);
      const secrets = requireValue(process.env.BETTER_AUTH_SECRETS);
      process.env.BETTER_AUTH_SECRETS = rotated(secrets);
      try {
        await scenario.process(chunk.id, lateFire);
        guarded.release();
        await delivery.done;
      } finally {
        process.env.BETTER_AUTH_SECRETS = secrets;
      }

      expect(mailedTo(requireValue(email))).toBe(0);
      expect((await endings(campaignId)).get(mailed)).toEqual([
        "skipped",
        "consent-withdrawn",
      ]);
    });

    test("consent withdrawn is found when deployments with and without the new secret entered the two", async () => {
      // Everyone shares the address; the last customer fills a second chunk.
      for (let index = 0; index < 100; index += 1) {
        await fixtures.addCustomer(
          `mixed-a-${String(index).padStart(3, "0")}`,
          { email: shared }
        );
      }
      const last = await fixtures.addCustomer("mixed-z", { email: shared });
      const campaignId = await activate({ skipPassHolders: true });
      await scenario.plan(firstFire);
      const chunks = (await read.units(campaignId))
        .filter((unit) => unit.kind === "fire-chunk")
        .toSorted((a, b) => a.key.localeCompare(b.key));
      expect(chunks).toHaveLength(2);
      const secrets = requireValue(process.env.BETTER_AUTH_SECRETS);
      const both = rotated(secrets);
      let delivered: string;
      try {
        process.env.BETTER_AUTH_SECRETS = both;
        await scenario.process(requireValue(chunks[1]).id, firstFire);
        expect([...(await endings(campaignId)).keys()]).toEqual([last]);
        process.env.BETTER_AUTH_SECRETS = secrets;
        await scenario.process(requireValue(chunks[0]).id, firstFire);
        const keys = (await fireAddresses(campaignId)).map(
          (row) => row.address_key
        );
        expect(new Set(keys).size).toBe(2);

        process.env.BETTER_AUTH_SECRETS = both;
        await scenario.planUntilQueued(firstFire, "deliver");
        const queued = (await read.units(campaignId))
          .filter(
            (unit) => unit.kind === "deliver" && unit.status === "enqueued"
          )
          .map((unit) => unit.id);
        const run = requireValue(
          (await read.runs(campaignId)).find(
            ({ dotypos_customer_id, work_unit_id }) =>
              dotypos_customer_id !== last && queued.includes(work_unit_id)
          )
        );
        delivered = run.dotypos_customer_id;
        const fetched = scenario.dotypos.gate("getCustomersByIds");
        const guarded = scenario.dotypos.gate("getCustomersByIds");
        const delivery = scenario.start(run.work_unit_id, firstFire);
        await fetched.reached;
        fetched.release();
        await guarded.reached;
        await withdrawConsent(last);
        guarded.release();
        await delivery.done;
      } finally {
        process.env.BETTER_AUTH_SECRETS = secrets;
      }

      expect(mailedTo(shared)).toBe(0);
      expect((await endings(campaignId)).get(delivered)).toEqual([
        "skipped",
        "consent-withdrawn",
      ]);
    });

    test("a secret rotated during the fire still recognises the address", async () => {
      await fixtures.addCustomer("rotated-a", { email: shared });
      await fixtures.addCustomer("rotated-b", { email: shared });
      const campaignId = await activate();
      const secrets = requireValue(process.env.BETTER_AUTH_SECRETS);
      try {
        await scenario.tick(firstFire);
        expect(mailedTo(shared)).toBe(1);
        process.env.BETTER_AUTH_SECRETS = rotated(secrets);
        await runFire(firstFire.add({ minutes: 15 }));
      } finally {
        process.env.BETTER_AUTH_SECRETS = secrets;
      }

      expect(mailedTo(shared)).toBe(1);
      expect([...(await endings(campaignId)).values()]).toContainEqual([
        "skipped",
        "already-sent-once",
      ]);
    });

    test("a send that never settles doesn't keep the other customer waiting", async () => {
      await fixtures.addCustomer("stuck-a", { email: shared });
      await fixtures.addCustomer("stuck-b", { email: shared });
      const campaignId = await activate();
      await scenario.tick(firstFire);
      expect(mailedTo(shared)).toBe(1);
      await pool.query(
        "update email_campaign_automation_runs set status = 'sending', outcome = null, ended_at = null, updated_at = $2 where campaign_id = $1 and outcome = 'sent'",
        [campaignId, firstFire.toString()]
      );

      await scenario.runUntil({
        from: firstFire.add({ minutes: 15 }),
        until: firstFire.add({ hours: 25 }),
        sameInstant: true,
      });

      expect(mailedTo(shared)).toBe(1);
      const waited = (await read.runs(campaignId)).find(
        (run) => run.status !== "sending"
      );
      expect(waited?.outcome_reason).toBe("already-sent-once");
      const { rows: deferrals } = await pool.query(
        "select 1 from email_campaign_automation_run_events where run_id = $1 and kind = 'deferred'",
        [waited?.id]
      );
      expect(deferrals.length).toBeLessThan(10);
      // A unit still working on the send may yet request it, so its consent
      // check still needs the addresses.
      const ofSend =
        "where campaign_id = $1 and kind = 'deliver' and send_id is not null";
      await pool.query(
        `update email_campaign_automation_work_units set status = 'claimed', claim_id = 'held', claim_expires_at = '2027-01-01', settled_at = null ${ofSend}`,
        [campaignId]
      );
      await scenario.tick(firstFire.add({ hours: 26 }));
      expect(await fireAddresses(campaignId)).toHaveLength(2);
      await pool.query(
        `update email_campaign_automation_work_units set status = 'done', claim_id = null, claim_expires_at = null, settled_at = $2 ${ofSend}`,
        [campaignId, firstFire.toString()]
      );
      await scenario.tick(firstFire.add({ hours: 27 }));
      expect(await fireAddresses(campaignId)).toEqual([]);
    });

    test("runs entered before addresses were kept still share one email", async () => {
      await fixtures.addCustomer("older-a", { email: shared });
      await fixtures.addCustomer("older-b", { email: shared });
      const campaignId = await activate();
      await scenario.planUntilQueued(firstFire, "deliver");
      await pool.query(
        "delete from email_campaign_automation_fire_addresses where campaign_id = $1",
        [campaignId]
      );

      await runFire(firstFire);

      expect(mailedTo(shared)).toBe(1);
    });

    test("an address changed to a shared one during the fire gets one email", async () => {
      const mover = await fixtures.addCustomer("moved-a");
      await fixtures.addCustomer("moved-b", { email: shared });
      await activate();
      await scenario.planUntilQueued(firstFire, "deliver");
      const profile = requireValue(scenario.dotypos.customers.get(mover));
      scenario.dotypos.customers.set(mover, { ...profile, email: shared });

      await runFire(firstFire);

      expect(mailedTo(shared)).toBe(1);
    });

    test("addresses that differ by a plus tag each get their email", async () => {
      const tagged = shared.replace("@", "+tag@");
      await fixtures.addCustomer("plain", { email: shared });
      await fixtures.addCustomer("tagged", { email: tagged });
      await activate();

      await runFire(firstFire);

      expect([mailedTo(shared), mailedTo(tagged)]).toEqual([1, 1]);
    });
  }
);
