import "@/shared/testing/workspace-test-env";

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import type { DotyposCustomerId } from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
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

    const weeklyFlow = (policies: { readonly skipPassHolders?: true } = {}) =>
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
      limits: { total: 4, deliver: 2 },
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

    const activate = async (policies?: Parameters<typeof weeklyFlow>[0]) =>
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

    const addressClaims = async (campaignId: CampaignId) =>
      (
        await pool.query<{ run_id: string; address_key: string }>(
          "select c.* from email_campaign_automation_address_claims c join email_campaign_automation_runs r on r.id = c.run_id where r.campaign_id = $1",
          [campaignId]
        )
      ).rows;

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

    test("each fire sends the address its own email, and an ended fire keeps no claim", async () => {
      await fixtures.addCustomer("weekly-a", { email: shared });
      await fixtures.addCustomer("weekly-b", { email: shared });
      const campaignId = await activate();

      await scenario.tick(firstFire);
      // The sibling still waits, so the address stays claimed.
      const claims = await addressClaims(campaignId);
      expect(claims).toHaveLength(1);
      expect(JSON.stringify(claims)).not.toContain(shared);
      await runFire(firstFire.add({ minutes: 15 }));
      expect(mailedTo(shared)).toBe(1);
      await scenario.tick(firstFire.add({ hours: 3 }));
      expect(await addressClaims(campaignId)).toEqual([]);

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
