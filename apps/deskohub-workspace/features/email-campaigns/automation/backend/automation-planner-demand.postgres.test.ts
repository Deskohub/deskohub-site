import "@/shared/testing/workspace-test-env";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { AutomationTrigger } from "@deskohub/workspace-admin-api";
import { emailAutomationJob } from "@deskohub/workspace-backend/features/email-campaigns/automation/backend/automation-planner.service";
import { Effect, Option } from "effect";
import {
  customerEvents,
  emailCampaignAutomationScheduleFires as fires,
} from "@/db/schema";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { createWorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { seedAutomationVersion } from "../../backend/email-campaigns.test-utils";
import { seedAutomationUnit } from "./automation-engine.test-utils";
import {
  automationScenarioLayer,
  makeEngineDotypos,
  runEngineAt,
} from "./automation-engine-scenario.test-utils";
import {
  automationFlowOf,
  conditionStep,
  seedAutomationRun,
  seedFlowAutomation,
  testCustomerId,
  waitStep,
} from "./automation-steps.test-utils";
import {
  drainAutomationUnitQueue,
  makeAutomationUnitQueueFake,
} from "./automation-unit-queue.test-utils";
import { PassReminderWritesOpen } from "./pass-reminder-write-policy";

const database =
  await createWorkspacePostgresSuiteDatabase("automation_demand");
afterAll(() => database?.close());
const now = Temporal.Instant.from("2027-01-11T09:02:00Z");
const activatedAt = now.subtract({ hours: 10 });
const customer = testCustomerId("demand")("customer");
const queue = makeAutomationUnitQueueFake();
const layer =
  database &&
  (await automationScenarioLayer({
    database,
    queue,
    dotypos: makeEngineDotypos(),
    reconcile: true,
  }));

describe.skipIf(!database)("automation planner demand on Postgres", () => {
  if (!database || !layer) return;
  const { db, pool } = database;
  const need = async (at = now) =>
    Option.getOrNull(
      await runEngineAt(emailAutomationJob.nextNeed, layer, at)
    )?.toString() ?? null;
  const plan = (at = now) =>
    runEngineAt(
      emailAutomationJob.run.pipe(
        Effect.provideService(PassReminderWritesOpen, Effect.succeed(true))
      ),
      layer,
      at
    );
  const seed = (trigger: AutomationTrigger, since = activatedAt) =>
    seedFlowAutomation(db, {
      activatedAt: since,
      flow: { ...automationFlowOf(), trigger },
    });
  const unit = (input: Parameters<typeof seedAutomationUnit>[1]) =>
    Effect.runPromise(seedAutomationUnit(db, { createdAt: now, ...input }));
  const reservation = async (at: Temporal.Instant) => {
    const [row] = await Effect.runPromise(
      workspaceFixtures(db).reservations([
        {
          stage: {
            reservation: "confirmed",
            payment: "paid",
            fulfillment: "fulfilled",
          },
          customer,
          at,
        },
      ])
    );
    if (!row) throw new Error("Missing reservation");
    return row.id;
  };

  beforeEach(async () => {
    await pool.query(`delete from email_campaign_automation_work_units;
   delete from email_campaign_automation_runs;
   delete from customer_events;
   delete from workspace_reservations;
   update email_campaigns set status='paused' where status='active';`);
    await pool.query(
      "update customer_event_sweeps set swept_until=$1,window_starts_at=null,window_ends_at=null,next_page=null",
      [now.toString()]
    );
  });

  test("an ordinary wake with no active campaigns neither opens a visit window nor re-arms", async () => {
    await reservation(now);
    await unit({
      kind: "preview",
      status: "done",
      settledAt: now.subtract({ hours: 200 }),
    });
    await unit({ kind: "future-release", status: "planned" });
    expect(await need()).toBeNull();
    expect(await plan()).toMatchObject({
      sweepPagesPlanned: 0,
      eventsReconciled: 1,
      pruned: { units: 1 },
    });
    expect(await need()).toBeNull();
  });

  for (const [tag, kind] of [
    ["ReservationBooked", "reservation-booked"],
    ["ReservationCancelled", "reservation-cancelled"],
    ["AccountCreated", "account-created"],
  ] as const) {
    test(`${tag} waits until its intake tick and is planned once`, async () => {
      await seed({ _tag: tag });
      const occurredAt = now.subtract({ minutes: 1 });
      const account = kind === "account-created";
      const id = account
        ? crypto.randomUUID()
        : await reservation(activatedAt.subtract({ hours: 1000 }));
      if (account)
        await pool.query("insert into customer_accounts (id) values ($1)", [
          id,
        ]);
      if (kind === "reservation-cancelled")
        await pool.query(
          "update workspace_reservations set reservation_cancelled_at=$1 where id=$2",
          [occurredAt.toString(), id]
        );
      await Effect.runPromise(
        db.insert(customerEvents).values({
          kind,
          occurredAt,
          recordedAt: now,
          dotyposCustomerId: customer,
          ...(account
            ? { customerAccountId: id }
            : { workspaceReservationId: id }),
        })
      );
      expect(await need()).toBe("2027-01-11T09:15:00Z");
      expect((await plan()).intake.unitsPlanned).toBe(0);
      const late = now.add({ hours: 6 });
      expect((await plan(late)).intake.unitsPlanned).toBe(1);
      expect((await plan(late)).intake.unitsPlanned).toBe(0);
    });
  }
  for (const tag of ["ReservationStarted", "ReservationFinished"] as const) {
    test(`${tag} coalesces possible boundaries and does not reopen a just-swept window`, async () => {
      await seed({ _tag: tag });
      expect(await need()).toBeNull();
      await reservation(activatedAt.subtract({ hours: 1000 }));
      expect(await need()).toBe("2027-01-11T09:15:00Z");
      expect((await plan()).sweepPagesPlanned).toBe(0);
      const late = now.add({ hours: 6 });
      expect((await plan(late)).sweepPagesPlanned).toBe(2);
      expect((await plan(late)).sweepPagesPlanned).toBe(0);
      await runEngineAt(drainAutomationUnitQueue(queue), layer, late);
      expect(await need(late)).toBe("2027-01-11T15:15:00Z");
      expect((await plan(late.add({ minutes: 2 }))).sweepPagesPlanned).toBe(0);
    });
  }

  test("a version edit still covers the last unswept visit before the edit", async () => {
    const { campaignId } = await seed({ _tag: "ReservationFinished" });
    await reservation(activatedAt.subtract({ hours: 1000 }));
    const versionId = await seedAutomationVersion(db, {
      campaignId,
      versionNumber: 2,
      activatedAt: now.add({ minutes: 1 }),
      purpose: "marketing",
      flow: automationFlowOf(),
    });
    await pool.query(
      "update email_campaign_automations set active_version_id=$1 where campaign_id=$2",
      [versionId, campaignId]
    );
    expect(await need(now.add({ minutes: 2 }))).toBe("2027-01-11T09:15:00Z");
    const tick = Temporal.Instant.from("2027-01-11T09:15:00Z");
    expect((await plan(tick)).sweepPagesPlanned).toBe(1);
    await runEngineAt(drainAutomationUnitQueue(queue), layer, tick);
    expect(await need(tick)).toBeNull();
  });

  test("missing captures trigger reconciliation even before there is an outbox event", async () => {
    await seed({ _tag: "ReservationBooked" });
    await reservation(now);
    expect(await need()).toBe(now.add({ minutes: 15 }).toString());
    expect((await plan()).eventsReconciled).toBe(1);
    expect(await need()).toBe("2027-01-11T09:15:00Z");
  });

  test("restoring a cancelled reservation still withdraws a paused run", async () => {
    const automation = await seed({ _tag: "ReservationCancelled" });
    const id = await reservation(activatedAt.subtract({ hours: 1000 }));
    const runId = await seedAutomationRun(db, {
      ...automation,
      customerId: customer,
      phase: "waiting",
      stepId: "send",
      stepEnteredAt: activatedAt,
      dueAt: now.add({ hours: 3 }),
    });
    await pool.query(
      "update email_campaign_automation_runs set trigger_kind='reservation-cancelled',trigger_reservation_id=$1 where id=$2",
      [id, runId]
    );
    await pool.query(
      "update workspace_reservations set updated_at=$1 where id=$2",
      [now.toString(), id]
    );
    await pool.query("update email_campaigns set status='paused' where id=$1", [
      automation.campaignId,
    ]);
    expect(await need()).toBe(now.add({ minutes: 15 }).toString());
    expect((await plan()).intake.withdrawnRuns).toBe(1);
    expect(await need()).toBeNull();
  });

  test("a six-hour gap replays ordered fires once, even with overlapping planners", async () => {
    const { campaignId } = await seed({
      _tag: "Schedule",
      calendar: { minutes: [0] },
    });
    await pool.query(
      "update email_campaign_automations set next_fire_at=$1 where campaign_id=$2",
      ["2027-01-11T10:00:00Z", campaignId]
    );
    expect(await need()).toBe("2027-01-11T10:00:00Z");
    const late = now.add({ hours: 6 });
    await Promise.all([plan(late), plan(late)]);
    expect(
      (
        await pool.query(
          "select extract(hour from fire_at at time zone 'UTC')::int as hour from email_campaign_automation_schedule_fires where campaign_id=$1 order by fire_at",
          [campaignId]
        )
      ).rows.map((r) => r.hour)
    ).toEqual([10, 11, 12, 13, 14, 15]);
    expect(await need(late)).toBe("2027-01-11T16:00:00Z");
  });

  for (const [tag, previous, due] of [
    ["EntryPackExpiring", "2027-03-27T09:00:00Z", "2027-03-28T08:00:00Z"],
    ["UnlimitedEnding", "2027-10-30T08:00:00Z", "2027-10-31T09:00:00Z"],
  ] as const) {
    test(`${tag} uses Prague 10:00 across DST and catches up the missed occurrence once`, async () => {
      const start = Temporal.Instant.from(previous).add({ minutes: 1 });
      await seed({ _tag: tag }, start);
      expect(await need(start)).toBe(due);
      const late = Temporal.Instant.from(due).add({ hours: 5, minutes: 59 });
      expect((await plan(late)).intake.unitsPlanned).toBe(1);
      expect((await plan(late)).intake.unitsPlanned).toBe(0);
      expect(await need(late)).toBe(
        late.add({ minutes: 10, microseconds: 1 }).toString()
      );
      await runEngineAt(drainAutomationUnitQueue(queue), layer, late);
      expect(await need(late)).toBe(
        Temporal.Instant.from(due).add({ hours: 24 }).toString()
      );
    });
  }

  test("waits and deferred sends round up, ready conditions and sends bypass dueAt", async () => {
    const automation = await seedFlowAutomation(db, {
      activatedAt,
      flow: automationFlowOf(
        waitStep("wait", { _tag: "Duration", count: 1, unit: "hour" }),
        conditionStep("condition", {
          _tag: "Group",
          operator: "and",
          filters: [],
        })
      ),
    });
    const dueAt = Temporal.Instant.from("2027-01-11T09:15:00.000001Z");
    await seedAutomationRun(db, {
      ...automation,
      customerId: customer,
      stepId: "wait",
      phase: "waiting",
      stepEnteredAt: activatedAt,
      dueAt,
    });
    expect(await need()).toBe("2027-01-11T09:30:00Z");
    await pool.query(
      "update email_campaign_automation_runs set step_id='send'"
    );
    expect(await need()).toBe("2027-01-11T09:30:00Z");
    for (const step of ["condition", "send"]) {
      await pool.query(
        "update email_campaign_automation_runs set step_id=$1, phase='ready'",
        [step]
      );
      expect(await need()).toBe(now.add({ minutes: 15 }).toString());
    }
    await Effect.runPromise(
      db.insert(fires).values({
        ...automation,
        fireAt: activatedAt,
        createdAt: now,
        status: "entering",
        chunksTotal: 1,
      })
    );
    await pool.query(
      "update email_campaign_automation_runs set trigger_kind='schedule'"
    );
    expect(await need()).toBe(now.add({ hours: 1 }).toString());
  });

  test("a lost enqueue, live claim and planned preview compete independently with stale work", async () => {
    await unit({
      kind: "deliver",
      status: "enqueued",
      createdAt: now.subtract({ hours: 24 }),
      enqueuedAt: now,
    });
    expect(await need()).toBeNull();
    await unit({ kind: "preview", status: "planned" });
    expect(await need()).toBe(now.add({ minutes: 15 }).toString());
    await unit({ kind: "deliver", status: "enqueued", enqueuedAt: now });
    expect(await need()).toBe(
      now.add({ minutes: 10, microseconds: 1 }).toString()
    );
    const expiry = now.add({ seconds: 330 });
    await unit({
      kind: "preview",
      status: "claimed",
      claimId: crypto.randomUUID(),
      claimExpiresAt: expiry,
      cancelRequestedAt: now,
    });
    expect(await need()).toBe(expiry.toString());
  });

  test("a failed page wakes at its key's retry time only while the cursor still needs it", async () => {
    await pool.query(
      "update customer_event_sweeps set window_starts_at=$1,window_ends_at=$2,next_page=1,updated_at=$2 where source='reservation-activity'",
      [activatedAt.toString(), now.toString()]
    );
    expect(await need()).toBe(now.add({ minutes: 15 }).toString());
    await plan();
    await pool.query(
      "update email_campaign_automation_work_units set status='failed',settled_at=$1,failures=3,created_at=$1",
      [now.toString()]
    );
    expect(await need()).toBe(now.add({ minutes: 4 }).toString());
    await pool.query(
      "update customer_event_sweeps set window_starts_at=null,window_ends_at=null,next_page=null"
    );
    expect(await need()).toBeNull();
  });
});
