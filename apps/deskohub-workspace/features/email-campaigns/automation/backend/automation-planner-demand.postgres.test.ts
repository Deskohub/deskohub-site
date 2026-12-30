import "@/shared/testing/workspace-test-env";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  DotyposReservationIdSchema,
  DotyposUnavailable,
} from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import type { AutomationTrigger } from "@deskohub/workspace-admin-api";
import { noRecoveryNeeded } from "@deskohub/workspace-backend/db/recovery-need";
import { makeWriteWake } from "@deskohub/workspace-backend/db/recovery-wake";
import {
  AutomationPlanner,
  emailAutomationJob,
} from "@deskohub/workspace-backend/features/email-campaigns/automation/backend/automation-planner.service";
import { plannedSweepPage } from "@deskohub/workspace-backend/features/email-campaigns/automation/backend/sweep-page";
import {
  recoveryWake,
  wakeBucket,
} from "@deskohub/workspace-backend/shared/backend/queue/recovery-wake";
import { consumeRecoveryWake } from "@deskohub/workspace-backend/workers/recovery-wake";
import { Deferred, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { WorkspaceDatabase } from "@/db/database.service";
import {
  customerEvents,
  emailCampaignAutomationScheduleFires as fires,
} from "@/db/schema";
import { makeMemoryQueue } from "@/shared/backend/queue/memory-queue.test-utils";
import { QueuePublisher } from "@/shared/backend/queue/queue-publisher";
import {
  makeDatabaseClient,
  openDatabasePool,
} from "@/shared/testing/workspace-database-pool.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { createWorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { seedAutomationVersion } from "../../backend/email-campaigns.test-utils";
import { seedAutomationUnit } from "./automation-engine.test-utils";
import { AutomationEngineHealth } from "./automation-engine-health.service";
import {
  automationScenarioLayer,
  makeEngineDotypos,
  makeEngineFixtures,
  runEngineAt,
} from "./automation-engine-scenario.test-utils";
import { automationFlowFixture } from "./automation-lifecycle.test-utils";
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
const dotypos = makeEngineDotypos();
const layer =
  database &&
  (await automationScenarioLayer({
    database,
    queue,
    dotypos,
    reconcile: true,
  }));

describe.skipIf(!database)("automation planner demand on Postgres", () => {
  if (!database || !layer) return;
  const { db, pool } = database;
  const job = emailAutomationJob(layer);
  const read = (at = now, gate = true) =>
    runEngineAt(
      job
        .nextNeed(at)
        .pipe(
          Effect.provideService(PassReminderWritesOpen, Effect.succeed(gate))
        ),
      layer,
      at
    );
  const need = async (at = now) => {
    const { due } = await read(at);
    return due === null
      ? null
      : Temporal.Instant.fromEpochMilliseconds(due).toString();
  };
  const plan = (at = now, scheduled = false, gate = true) =>
    runEngineAt(
      Effect.flatMap(AutomationPlanner, (p) =>
        scheduled ? p.plan : p.planDue
      ).pipe(
        Effect.provideService(PassReminderWritesOpen, Effect.succeed(gate))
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

  const fixtures = makeEngineFixtures(database, dotypos, "forecast");
  const book = async (startsAt: Temporal.Instant, endsAt: Temporal.Instant) => {
    const id = await fixtures.book({
      label: crypto.randomUUID(),
      customer,
      startsAt,
      endsAt,
    });
    // Isolate live visit boundaries from booked-event reconciliation.
    await pool.query(
      "update workspace_reservations set reservation_confirmed_at=$1 where id=$2",
      [activatedAt.subtract({ hours: 1000 }).toString(), id]
    );
    return id;
  };
  const drain = (at: Temporal.Instant) =>
    runEngineAt(drainAutomationUnitQueue(queue), layer, at);
  beforeEach(async () => {
    queue.dropPending();
    dotypos.setReservations([]);
    dotypos.onRequest(undefined);
    dotypos.resetCalls();
    await pool.query(
      "update email_campaign_automation_engine set visit_lookup_failed_at=null,last_planned_at=null"
    );

    await pool.query(`delete from email_campaign_automation_work_units;
   delete from email_campaign_automation_runs;
   delete from customer_events;
   delete from customer_marketing_consents;
   delete from workspace_reservations;
   delete from auth."user" where id='frozen-account';
   delete from customer_accounts where id='frozen-account';
   update email_campaigns set status='paused' where status='active';`);
    await pool.query(
      `insert into customer_event_sweeps(source,swept_until)
        values ('reservation-activity',$1),('reservation-activity-reconcile',$1)
        on conflict (source) do update set swept_until=$1,window_starts_at=null,window_ends_at=null,next_page=null`,
      [now.toString()]
    );
  });

  const delivery = {
    topic: recoveryWake.topic,
    messageId: "visit-wake",
    deliveryCount: 1,
    payload: { version: 1, dueBucket: now.epochMilliseconds, generation: 3 },
  };
  const wakeWithHook = async () => {
    const connectionString = pool.options.connectionString;
    if (!connectionString) throw new Error("Missing scratch database");
    const tasks = makeMemoryQueue();
    const publisher = await Effect.runPromise(
      Effect.provide(QueuePublisher, tasks.layer)
    );
    let writeTime = now;
    const native = await openDatabasePool({
      connectionString,
      maxConnections: 4,
      writeWake: makeWriteWake(
        publisher,
        Effect.sync(() => writeTime.epochMilliseconds)
      ),
    });
    try {
      const client = await Effect.runPromise(makeDatabaseClient(native));
      const engine = await automationScenarioLayer({
        database: {
          ...database,
          db: client,
          databasePool: native,
          layer: Layer.succeed(
            WorkspaceDatabase,
            WorkspaceDatabase.make(client)
          ),
        },
        queue,
        dotypos,
        reconcile: true,
      });
      const calls: string[] = [];
      const wake = consumeRecoveryWake([
        emailAutomationJob(engine),
        {
          name: "other",
          run: Effect.sync(() => calls.push("run")),
          nextNeed: () =>
            Effect.sync(() => {
              calls.push("read");
              return noRecoveryNeeded;
            }),
        },
      ]);
      const run = async (at = now) => {
        writeTime = at;
        const result = await runEngineAt(
          wake(delivery, "durable").pipe(Effect.provide(tasks.layer)),
          engine,
          at
        );
        expect(result).toEqual({ _tag: "Handled" });
        expect(calls.splice(0)).toEqual(["run", "read"]);
      };
      return { run, tasks, engine, close: native.close };
    } catch (error) {
      await native.close();
      throw error;
    }
  };

  test("recovery limit: a closed pass gate never schedules reminder pages", async () => {
    await seed({ _tag: "EntryPackExpiring" });
    for (const minutes of [0, 13, 26, 39]) {
      const at = now.add({ minutes });
      expect((await plan(at, false, false)).intake.unitsPlanned).toBe(0);
      expect(await read(at, false)).toEqual(noRecoveryNeeded);
    }
  });

  test("health does not call the reminder gate or assume that a reminder can run", async () => {
    await seed({ _tag: "UnlimitedEnding" });
    await pool.query(
      "update email_campaign_automation_engine set last_planned_at=$1",
      [now.toString()]
    );
    const report = await runEngineAt(
      Effect.flatMap(AutomationEngineHealth, (health) => health.get).pipe(
        Effect.provideService(
          PassReminderWritesOpen,
          Effect.die("unexpected live gate read")
        )
      ),
      layer,
      now.add({ hours: 1 })
    );
    expect(report.warnings).not.toContain("planner-stale");
  });

  for (const stepId of ["send", "condition"] as const) {
    test(`recovery limit: a replacement ${stepId} unit inherits the failed step's age`, async () => {
      const automation = await seedFlowAutomation(db, {
        activatedAt,
        flow: automationFlowOf(
          conditionStep("condition", {
            _tag: "Group",
            operator: "and",
            filters: [],
          })
        ),
      });
      await seedAutomationRun(db, {
        ...automation,
        customerId: customer,
        stepId,
        phase: "ready",
        stepEnteredAt: now,
        dueAt: now,
      });
      await plan();
      await pool.query(
        "update email_campaign_automation_runs set work_unit_id=null; update email_campaign_automation_work_units set status='failed', settled_at=created_at, failures=1"
      );
      const late = now.add({ hours: 25 });
      const expired = { due: null, outstanding: 1, agedOut: 1 };
      expect(await read(late)).toEqual(expired);
      const summary = await plan(late);
      expect(
        (stepId === "send" ? summary.sends : summary.conditions).unitsPlanned
      ).toBe(1);
      expect(await read(late)).toEqual(expired);
    });
  }
  const checkAt = Temporal.Instant.from("2027-01-11T09:30:00Z");
  const openCursor = async (
    source: "reservation-activity" | "reservation-activity-reconcile",
    at: Temporal.Instant,
    failed = false
  ) => {
    const endsAt = failed
      ? at.subtract({ hours: 25 })
      : at.subtract({ minutes: 45 });
    const startsAt = endsAt.subtract({ hours: 1 });
    await pool.query(
      "update customer_event_sweeps set swept_until=$2,window_starts_at=$2,window_ends_at=$3,next_page=1,updated_at=$3 where source=$1",
      [source, startsAt.toString(), endsAt.toString()]
    );
    await unit({
      kind: "sweep-page",
      key: plannedSweepPage({ source, window: { startsAt, endsAt }, page: 1 })
        .key,
      createdAt: failed ? endsAt : at,
      ...(failed
        ? { status: "failed", settledAt: at }
        : {
            status: "claimed",
            claimId: crypto.randomUUID(),
            claimExpiresAt: at.add({ minutes: 45 }),
          }),
    });
    if (failed)
      await pool.query(
        "update email_campaign_automation_work_units set failures=7 where status='failed'"
      );
  };

  for (const clock of ["idle", "progressing", "aged out", "missing"] as const) {
    for (const reconcile of [
      "eligible",
      "next hour",
      "open",
      "missing",
    ] as const) {
      for (const visit of [
        "future",
        "just due",
        "overdue",
        "captured",
      ] as const) {
        test(`visit windows: clock ${clock}, reconcile ${reconcile}, ${visit}`, async () => {
          await seed({ _tag: "ReservationFinished" });
          const finish = checkAt.add({
            minutes: { future: 15, "just due": 0, overdue: -15, captured: -15 }[
              visit
            ],
          });
          const id = await book(now, finish);
          if (visit === "captured") {
            await Effect.runPromise(
              db.insert(customerEvents).values({
                kind: "reservation-finished",
                occurredAt: finish,
                recordedAt: finish,
                automationProcessedAt: finish,
                workspaceReservationId: id,
                dotyposCustomerId: customer,
              })
            );
          }
          if (clock === "missing")
            await pool.query(
              "delete from customer_event_sweeps where source='reservation-activity'"
            );
          if (clock === "progressing" || clock === "aged out")
            await openCursor(
              "reservation-activity",
              checkAt,
              clock === "aged out"
            );
          if (reconcile === "missing")
            await pool.query(
              "delete from customer_event_sweeps where source='reservation-activity-reconcile'"
            );
          if (reconcile === "open")
            await openCursor("reservation-activity-reconcile", checkAt);
          if (reconcile === "eligible")
            await pool.query(
              "update customer_event_sweeps set swept_until=$1 where source='reservation-activity-reconcile'",
              [now.subtract({ hours: 1 }).toString()]
            );

          // Both live claims last beyond the next hour. The aged page is
          // backed off until 10:30 and has no recovery wake of its own.
          const page =
            clock === "progressing" || reconcile === "open"
              ? checkAt.add({ minutes: 45 }).toString()
              : null;
          const tick = visit === "future" ? finish : checkAt;
          let capture: Temporal.Instant | null = null;
          if (visit !== "captured") {
            if (clock === "idle" || reconcile === "eligible") capture = tick;
            else if (reconcile === "next hour")
              capture = checkAt.add({ minutes: 30 });
          }
          expect(await need(checkAt)).toBe(capture?.toString() ?? page);
          const attempts =
            capture && Temporal.Instant.compare(capture, tick) > 0
              ? [tick, capture]
              : [tick];
          for (const at of attempts) {
            const shouldCapture = capture === at;
            const summary = await plan(at);
            expect(summary.sweepPagesPlanned > 0).toBe(shouldCapture);
            await drain(at);
            const recorded = await pool.query(
              "select 1 from customer_events where kind='reservation-finished' and workspace_reservation_id=$1",
              [id]
            );
            expect(recorded.rows).toHaveLength(
              visit === "captured" || shouldCapture ? 1 : 0
            );
            if (!shouldCapture)
              expect(await need(at)).toBe(capture?.toString() ?? page);
          }
        });
      }
    }
  }

  test("an edit preserves a moved visit behind the clock until the hourly lookback can capture it", async () => {
    const { campaignId } = await seed({ _tag: "ReservationFinished" });
    const finish = checkAt.subtract({ minutes: 15 });
    await book(now, finish);
    const versionId = await seedAutomationVersion(db, {
      campaignId,
      versionNumber: 2,
      activatedAt: finish.add({ minutes: 1 }),
      purpose: "marketing",
      flow: automationFlowOf(),
    });
    await pool.query(
      "update email_campaign_automations set active_version_id=$1 where campaign_id=$2",
      [versionId, campaignId]
    );
    await pool.query("update customer_event_sweeps set swept_until=$1", [
      checkAt.toString(),
    ]);
    const hour = checkAt.add({ minutes: 30 });
    expect(await need(checkAt)).toBe(hour.toString());
    expect((await plan(checkAt)).sweepPagesPlanned).toBe(0);
    expect((await plan(hour)).sweepPagesPlanned).toBe(2);
    await drain(hour);
    expect((await plan(hour)).intake.unitsPlanned).toBe(1);
  });

  test("reconciliation cannot recover a visit outside its next lookback", async () => {
    const hour = checkAt.add({ minutes: 30 });
    const old = hour.subtract({ hours: 24 });
    await seed({ _tag: "ReservationFinished" }, old.subtract({ hours: 1 }));
    await book(old.subtract({ minutes: 30 }), old);
    await openCursor("reservation-activity", checkAt, true);
    expect(await need(checkAt)).toBeNull();
    expect((await plan(hour)).sweepPagesPlanned).toBe(0);
    expect(await need(hour)).toBeNull();
  });

  test("open cursors keep the day of retries a failed visit read already started", async () => {
    await seed({ _tag: "ReservationFinished" });
    await book(now, checkAt.add({ minutes: 15 }));
    const failedAt = checkAt.subtract({ hours: 3 });
    await pool.query(
      "update email_campaign_automation_engine set visit_lookup_failed_at=$1",
      [failedAt.toString()]
    );
    const failure = async () =>
      (
        await pool.query(
          "select visit_lookup_failed_at at from email_campaign_automation_engine where id=1"
        )
      ).rows[0]?.at;
    const recorded = await failure();
    expect(recorded).not.toBeNull();
    await openCursor("reservation-activity", checkAt);
    await openCursor("reservation-activity-reconcile", checkAt);
    // Only the pages' own claims ask for a wake.
    expect(await need(checkAt)).toBe(checkAt.add({ minutes: 45 }).toString());
    expect(await failure()).toEqual(recorded);

    await pool.query(
      "update customer_event_sweeps set window_starts_at=null,window_ends_at=null,next_page=null; delete from email_campaign_automation_work_units"
    );
    dotypos.fail(
      new DotyposUnavailable({
        operation: "listActiveReservationsPage",
        reason: "timeout",
      })
    );
    expect(await read(failedAt.add({ hours: 24 }))).toEqual({
      due: null,
      outstanding: 1,
      agedOut: 1,
    });
  });

  test("a finish captured before its tick leaves only the event's own deadline", async () => {
    await seed({ _tag: "ReservationFinished" });
    const finish = checkAt.subtract({ minutes: 10 });
    const at = checkAt.subtract({ minutes: 5 });
    const id = await book(now, finish);
    const deadline = { due: checkAt.epochMilliseconds, agedOut: 0 };
    expect(await read(at)).toEqual({ ...deadline, outstanding: 1 });
    await Effect.runPromise(
      db.insert(customerEvents).values({
        kind: "reservation-finished",
        occurredAt: finish,
        recordedAt: at,
        workspaceReservationId: id,
        dotyposCustomerId: customer,
      })
    );
    expect(await read(at)).toEqual({ ...deadline, outstanding: 1 });
    await pool.query("update customer_events set automation_processed_at=$1", [
      at.toString(),
    ]);
    expect(await read(at)).toEqual(noRecoveryNeeded);
  });

  test("recovery limit: an open page determines the retry for a blocked visit", async () => {
    await seed({ _tag: "ReservationFinished" });
    await book(now, now.add({ minutes: 7 }));
    await pool.query(
      "update customer_event_sweeps set swept_until=$1 where source='reservation-activity'",
      [now.subtract({ minutes: 5 }).toString()]
    );
    await plan(now, true);
    queue.dropPending();
    for (const minutes of [13, 14, 15]) {
      const at = now.add({ minutes });
      expect((await plan(at)).sweepPagesPlanned).toBe(0);
      expect(await need(at)).toBe("2027-01-11T09:25:00.001Z");
    }
  });

  test("recovery limit: a pending one-off email cannot defer forever", async () => {
    const customerId = await fixtures.addCustomer("waiting");
    const automation = await seedFlowAutomation(db, {
      activatedAt,
      flow: automationFlowFixture({
        trigger: { _tag: "AccountCreated" },
        steps: [{ _tag: "Send", id: "send", oneOffCampaignGap: { days: 14 } }],
      }),
    });
    await fixtures.deliverOneOffCampaign({
      customer: customerId,
      status: "pending",
      batched: false,
      at: now.subtract({ minutes: 1 }),
    });
    await seedAutomationRun(db, {
      ...automation,
      customerId,
      stepId: "send",
      phase: "ready",
      stepEnteredAt: now,
      dueAt: now,
    });
    for (const hours of [0, 25, 48]) {
      const at = now.add({ hours });
      await plan(at);
      await drain(at);
      expect(await need(at)).toBe(hours ? null : "2027-01-11T09:15:00Z");
    }
  });

  test("a long Wait and a scheduled Send each keep a day of recovery from eligibility", async () => {
    const due = Temporal.Instant.from("2027-01-25T09:00:00Z");
    const customerId = await fixtures.addCustomer("later");
    const send = await seedFlowAutomation(db, {
      activatedAt,
      flow: automationFlowFixture({
        trigger: { _tag: "AccountCreated" },
        steps: [{ _tag: "Send", id: "send", oneOffCampaignGap: { days: 14 } }],
      }),
    });
    await fixtures.deliverOneOffCampaign({
      customer: customerId,
      at: now.subtract({ minutes: 2 }),
    });
    await seedAutomationRun(db, {
      ...send,
      customerId,
      stepId: "send",
      phase: "ready",
      stepEnteredAt: now,
      dueAt: now,
    });
    await plan();
    await drain(now);
    expect(await need()).toBe(due.toString());
    const wait = await seedFlowAutomation(db, {
      activatedAt,
      flow: automationFlowOf(
        waitStep("wait", { _tag: "Duration", count: 14, unit: "day" })
      ),
    });
    await seedAutomationRun(db, {
      ...wait,
      customerId,
      stepId: "wait",
      phase: "waiting",
      stepEnteredAt: now,
      dueAt: due,
    });
    expect(await read(now.add({ hours: 48 }))).toEqual({
      due: due.epochMilliseconds,
      outstanding: 2,
      agedOut: 0,
    });
    // The timer moves both onto ready delivery units. The delivery that
    // observed the gap must remember it even after returning to ready.
    await plan(due);
    expect(await read(due.add({ hours: 23 }))).toMatchObject({
      outstanding: 2,
      agedOut: 0,
    });
    expect(await read(due.add({ hours: 24 }))).toEqual({
      due: null,
      outstanding: 2,
      agedOut: 2,
    });
  });

  test("a repacked intake unit inherits the original event's eligibility", async () => {
    await seed({ _tag: "ReservationBooked" });
    const at = now.subtract({ minutes: 2 });
    const id = await reservation(at);
    await Effect.runPromise(
      db.insert(customerEvents).values({
        kind: "reservation-booked",
        occurredAt: at,
        recordedAt: at,
        workspaceReservationId: id,
        dotyposCustomerId: customer,
      })
    );
    await plan();
    await pool.query(
      "update customer_events set automation_unit_id=null; update email_campaign_automation_work_units set status='failed', settled_at=created_at, failures=1"
    );
    const late = now.add({ hours: 25 });
    expect((await plan(late)).intake.unitsPlanned).toBe(1);
    expect(await read(late)).toEqual({ due: null, outstanding: 1, agedOut: 1 });
  });

  // Disable business progress and promotion, but run the real wake planner,
  // reaper and deadline reads. Dropping every delivery exercises reclaims
  // and rotating enqueue times without letting a handler settle the work.
  const frozen = [
    {
      name: "schedule, wait, condition and send",
      outstanding: 4,
      seed: async () => {
        const { campaignId } = await seed({
          _tag: "Schedule",
          calendar: { minutes: [0] },
        });
        await pool.query(
          "update email_campaign_automations set next_fire_at=$1 where campaign_id=$2",
          [now.toString(), campaignId]
        );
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
        for (const stepId of ["wait", "condition", "send"]) {
          await seedAutomationRun(db, {
            ...automation,
            customerId: testCustomerId("frozen")(stepId),
            stepId,
            phase: stepId === "wait" ? "waiting" : "ready",
            stepEnteredAt: now,
            dueAt: now.subtract({ minutes: 2 }),
          });
        }
      },
    },
    {
      name: "standing and restored cancellations",
      outstanding: 2,
      seed: async () => {
        const automation = await seed({ _tag: "ReservationCancelled" });
        for (const restored of [true, false]) {
          const id = await reservation(activatedAt.subtract({ hours: 1000 }));
          const run = await seedAutomationRun(db, {
            ...automation,
            customerId: testCustomerId("withdraw")(id),
            stepId: "send",
            phase: "ready",
            stepEnteredAt: now,
            dueAt: now,
          });
          await pool.query(
            "update email_campaign_automation_runs set trigger_kind=$1,trigger_reservation_id=$2 where id=$3",
            [restored ? "reservation-cancelled" : "reservation-booked", id, run]
          );
          await pool.query(
            "update workspace_reservations set updated_at=$1,reservation_cancelled_at=$2 where id=$3",
            [now.toString(), restored ? null : now.toString(), id]
          );
          if (!restored)
            await Effect.runPromise(
              db.insert(customerEvents).values({
                kind: "reservation-cancelled",
                workspaceReservationId: id,
                dotyposCustomerId: customer,
                occurredAt: now,
                recordedAt: now,
              })
            );
        }
        await pool.query(
          "update email_campaigns set status='paused' where id=$1",
          [automation.campaignId]
        );
      },
    },
    {
      name: "outbox and missing booking, cancellation and account events",
      outstanding: 4,
      seed: async () => {
        await seed({ _tag: "ReservationBooked" });
        await reservation(now);
        const id = await reservation(activatedAt.subtract({ hours: 1000 }));
        await pool.query(
          "update workspace_reservations set reservation_cancelled_at=$1 where id=$2",
          [now.toString(), id]
        );
        await Effect.runPromise(
          db.insert(customerEvents).values({
            kind: "reservation-finished",
            workspaceReservationId: id,
            dotyposCustomerId: customer,
            occurredAt: now.subtract({ minutes: 2 }),
            recordedAt: now,
          })
        );
        await pool.query(
          `with account as (
          insert into customer_accounts(id,dotypos_customer_id,created_at) values ('frozen-account','frozen-customer',$1) returning id)
          insert into auth."user"(id,name,email,email_verified) select id,'Test',$2,true from account`,
          [now.toString(), testEmailAddress("frozen")]
        );
      },
    },
    {
      name: "planned, claimed, enqueued and cancelled units",
      outstanding: 4,
      seed: async () => {
        await unit({ kind: "preview", status: "planned" });
        await unit({ kind: "deliver", status: "enqueued", enqueuedAt: now });
        for (const cancelled of [true, false])
          await unit({
            kind: "preview",
            status: "claimed",
            claimId: crypto.randomUUID(),
            claimExpiresAt: now.add({ minutes: 10 }),
            ...(cancelled && { cancelRequestedAt: now }),
          });
      },
    },
    {
      name: "open and failed sweep pages",
      outstanding: 2,
      seed: async () => {
        await pool.query(
          "update customer_event_sweeps set window_starts_at=$1,window_ends_at=$2,next_page=1,updated_at=$2",
          [activatedAt.toString(), now.toString()]
        );
        await unit({
          kind: "sweep-page",
          status: "failed",
          settledAt: now.subtract({ hours: 1 }),
          key: plannedSweepPage({
            source: "reservation-activity",
            window: { startsAt: activatedAt, endsAt: now },
            page: 1,
          }).key,
        });
      },
    },
    {
      name: "one eligible reminder date",
      outstanding: 1,
      seed: async () => {
        const { campaignId } = await seed({ _tag: "EntryPackExpiring" });
        // Tomorrow's real occurrence is new work. End this version today.
        await seedAutomationVersion(db, {
          campaignId,
          versionNumber: 2,
          activatedAt: now,
          purpose: "marketing",
          flow: automationFlowOf(),
        });
      },
    },
    {
      name: "uncaptured visit start and finish",
      outstanding: 2,
      seed: async () => {
        await seed({ _tag: "ReservationStarted" });
        await seed({ _tag: "ReservationFinished" });
        await book(now.subtract({ minutes: 30 }), now.subtract({ minutes: 2 }));
        await pool.query("update customer_event_sweeps set swept_until=$1", [
          activatedAt.toString(),
        ]);
      },
    },
    {
      name: "a failed clock page with an independent hourly lookback",
      outstanding: 2,
      seed: async () => {
        await seed({ _tag: "ReservationFinished" });
        await book(now.subtract({ minutes: 30 }), now.subtract({ minutes: 2 }));
        await openCursor("reservation-activity", now, true);
      },
    },
    {
      name: "unavailable visit provider",
      outstanding: 1,
      seed: async () => {
        await seed({ _tag: "ReservationFinished" });
        await reservation(activatedAt.subtract({ hours: 1000 }));
        dotypos.fail(
          new DotyposUnavailable({
            operation: "listActiveReservationsPage",
            reason: "timeout",
          })
        );
      },
    },
  ];
  for (const scenario of frozen) {
    test(`48 hours without progress: ${scenario.name}`, async () => {
      await scenario.seed();
      const stalled = await automationScenarioLayer({
        database,
        queue,
        dotypos,
        planning: [],
        limits: { total: 0, deliver: 0 },
      });
      const cycle = (at: Temporal.Instant) =>
        runEngineAt(
          Effect.flatMap(AutomationPlanner, (planner) =>
            planner.planDue.pipe(Effect.andThen(planner.nextNeed(at)))
          ).pipe(
            Effect.provideService(PassReminderWritesOpen, Effect.succeed(true))
          ),
          stalled,
          at
        );
      let at = now;
      let attempts = 0;
      while (Temporal.Instant.compare(at, now.add({ hours: 24 })) < 0) {
        const { outstanding, due } = await cycle(at);
        queue.dropPending();
        if (!attempts) expect(outstanding).toBe(scenario.outstanding);
        if (due === null) break;
        expect(++attempts).toBeLessThanOrEqual(144);
        expect(due - at.epochMilliseconds).toBeGreaterThanOrEqual(10 * 60_000);
        at = Temporal.Instant.fromEpochMilliseconds(
          wakeBucket(at.epochMilliseconds, due)
        );
      }
      expect(attempts).toBeGreaterThan(0);
      for (const hours of [24, 48])
        expect((await cycle(now.add({ hours }))).due).toBeNull();
    }, 120000);
  }

  test("a full wake skips speculative windows and publishes only the end tick, then the unit commit arms real follow-up", async () => {
    await seed({ _tag: "ReservationFinished" });
    await pool.query("update customer_event_sweeps set swept_until=$1", [
      now.subtract({ hours: 4 }).toString(),
    ]);
    await reservation(activatedAt.subtract({ hours: 1000 }));
    const wake = await wakeWithHook();
    try {
      await wake.run();
      expect(wake.tasks.published()).toEqual([]);
      expect(queue.pending()).toEqual([]);
      await book(now.subtract({ minutes: 10 }), now.add({ minutes: 40 }));
      await wake.run();
      const tick = Temporal.Instant.from("2027-01-11T09:45:00Z");
      expect(wake.tasks.published().map((task) => task.message)).toEqual([
        { version: 1, generation: 4, dueBucket: tick.epochMilliseconds },
      ]);
      await wake.run(tick);
      expect(queue.pending().length).toBeGreaterThan(0);
      await runEngineAt(drainAutomationUnitQueue(queue), wake.engine, tick);
      expect(wake.tasks.published().map((task) => task.message)).toContainEqual(
        {
          version: 1,
          generation: 0,
          dueBucket: tick.add({ minutes: 2 }).epochMilliseconds,
        }
      );
    } finally {
      await wake.close();
    }
  });

  test("an unavailable visit lookup lets other jobs finish and retries within 15 minutes after rounding", async () => {
    await seed({ _tag: "ReservationFinished" });
    await reservation(activatedAt.subtract({ hours: 1000 }));
    await pool.query("update customer_event_sweeps set swept_until=$1", [
      now.subtract({ hours: 2 }).toString(),
    ]);
    dotypos.fail(
      new DotyposUnavailable({
        operation: "listActiveReservationsPage",
        reason: "timeout",
      })
    );
    const wake = await wakeWithHook();
    try {
      // Allow one minute for the sweep and exercise a fractional minute
      // at publication so the successor rounds up to the next bucket.
      await wake.run(now.add({ minutes: 1, milliseconds: 1 }));
      expect(wake.tasks.published().map((task) => task.message)).toEqual([
        {
          version: 1,
          generation: 4,
          dueBucket: now.add({ minutes: 15 }).epochMilliseconds,
        },
      ]);
      dotypos.onRequest(undefined);
      await wake.run(now.add({ minutes: 15 }));
      expect(wake.tasks.published()).toHaveLength(1);
    } finally {
      await wake.close();
    }
  });

  test("failure stamps and their reset never arm a write wake outside the consumer", async () => {
    await seed({ _tag: "ReservationFinished" });
    await reservation(activatedAt.subtract({ hours: 1000 }));
    const wake = await wakeWithHook();
    try {
      const forecast = emailAutomationJob(wake.engine).nextNeed(now);
      const restore = dotypos.fail(
        new DotyposUnavailable({
          operation: "listActiveReservationsPage",
          reason: "timeout",
        })
      );
      expect(await runEngineAt(forecast, wake.engine, now)).toEqual({
        outstanding: 1,
        agedOut: 0,
        due: now.add({ minutes: 13 }).epochMilliseconds,
      });
      restore();
      expect(await runEngineAt(forecast, wake.engine, now)).toEqual(
        noRecoveryNeeded
      );
      expect(wake.tasks.published()).toEqual([]);
    } finally {
      await wake.close();
    }
  });

  test("a hanging lookup times out inside the consumer's deadline and publishes its own retry", async () => {
    await seed({ _tag: "ReservationFinished" });
    await reservation(activatedAt.subtract({ hours: 1000 }));
    const tasks = makeMemoryQueue();
    await runEngineAt(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        dotypos.onRequest(() =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never)
          )
        );
        const fiber = yield* consumeRecoveryWake([job])(
          delivery,
          "durable"
        ).pipe(Effect.provide(tasks.layer), Effect.forkChild);
        yield* Deferred.await(started);
        yield* TestClock.adjust("9 seconds");
        expect(yield* Fiber.join(fiber)).toEqual({ _tag: "Handled" });
      }),
      layer,
      now
    );
    expect(tasks.published().map((task) => task.message)).toEqual([
      {
        version: 1,
        generation: 4,
        dueBucket: now.add({ minutes: 13 }).epochMilliseconds,
      },
    ]);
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
  for (const [tag, due] of [
    ["ReservationStarted", "2027-01-11T09:15:00Z"],
    ["ReservationFinished", "2027-01-11T10:30:00Z"],
  ] as const) {
    test(`${tag} asks only for its own boundary and catches it once after six hours`, async () => {
      await seed({ _tag: tag });
      await reservation(activatedAt.subtract({ hours: 1000 }));
      expect(await need()).toBeNull();
      expect(await need(now.add({ hours: 6 }))).toBeNull();
      const start = Temporal.Instant.from("2027-01-11T09:15:00Z");
      await book(start, start.add({ hours: 1, minutes: 1 }));
      expect(await need()).toBe(due);
      const late = now.add({ hours: 6 });
      expect(await need(late)).toBe(late.toString());
      expect((await plan(late)).sweepPagesPlanned).toBe(2);
      expect((await plan(late)).sweepPagesPlanned).toBe(0);
      await drain(late);
      expect((await plan(late)).intake.unitsPlanned).toBe(1);
      expect((await plan(late)).intake.unitsPlanned).toBe(0);
      await drain(late);
      expect(await need(late)).toBeNull();
    });
  }

  test("a stuck visit cursor ages out by the missed tick without hiding tomorrow's finish", async () => {
    await seed({ _tag: "ReservationFinished" });
    const tick = Temporal.Instant.from("2027-01-11T09:15:00Z");
    await book(now, tick);
    const nextDay = tick.add({ hours: 24 });
    expect(await need(nextDay.subtract({ seconds: 1 }))).toBe(
      nextDay.subtract({ seconds: 1 }).toString()
    );
    expect(await read(nextDay)).toEqual({
      due: null,
      outstanding: 1,
      agedOut: 1,
    });
    await book(nextDay, nextDay.add({ minutes: 8 }));
    expect(await read(nextDay)).toEqual({
      due: nextDay.add({ minutes: 15 }).epochMilliseconds,
      outstanding: 2,
      agedOut: 1,
    });
  });

  test("a lagging clock cursor never re-arms a visit already captured by reconciliation", async () => {
    await seed({ _tag: "ReservationFinished" });
    const tick = Temporal.Instant.from("2027-01-11T09:15:00Z");
    await book(now, tick);
    await plan(tick);
    await drain(tick);
    await plan(tick);
    await drain(tick);
    await pool.query(
      "update customer_event_sweeps set swept_until=$1 where source='reservation-activity'",
      [now.toString()]
    );
    expect((await plan(tick)).sweepPagesPlanned).toBe(0);
    expect(await read(tick)).toEqual(noRecoveryNeeded);
  });

  test("a start exactly on the tick is visible in the sweep at that tick", async () => {
    await seed({ _tag: "ReservationStarted" });
    const tick = Temporal.Instant.from("2027-01-11T09:15:00Z");
    await book(tick, tick.add({ hours: 1 }));
    await plan(tick);
    await drain(tick);
    expect((await plan(tick)).intake.unitsPlanned).toBe(1);
  });

  test("moves later and earlier are read afresh, even after a quiet window", async () => {
    await seed({ _tag: "ReservationFinished" });
    const id = await book(now, now.add({ minutes: 10 }));
    expect(await need()).toBe("2027-01-11T09:15:00Z");
    fixtures.moveVisit(id, { startsAt: now, endsAt: now.add({ hours: 2 }) });
    const old = Temporal.Instant.from("2027-01-11T09:15:00Z");
    await plan(old);
    await drain(old);
    await plan(old);
    expect(await need(old)).toBe("2027-01-11T11:15:00Z");
    fixtures.moveVisit(id, { startsAt: now, endsAt: now.add({ minutes: 42 }) });
    expect(await need(old)).toBe("2027-01-11T09:45:00Z");
    const later = now.add({ hours: 1 });
    expect(await need(later)).toBe(later.toString());
    await plan(later);
    await drain(later);
    expect((await plan(later)).intake.unitsPlanned).toBe(1);
  });

  test("only linked counted reservations on any page can wake a finished trigger", async () => {
    await seed({ _tag: "ReservationFinished" });
    await book(now, now.add({ hours: 8 }));
    const [sample] = dotypos.reservations.values();
    if (!sample) throw new Error("Missing visit");
    for (let i = 0; i < 100; i++) {
      const id = DotyposReservationIdSchema.make(`foreign-${i}`);
      dotypos.reservations.set(id, {
        ...sample,
        id,
        endDate: now.add({ minutes: 3 }).toString(),
      });
    }
    const cancelled = await book(now, now.add({ minutes: 4 }));
    await pool.query(
      "update workspace_reservations set reservation_state='cancelled',reservation_cancelled_at=$1 where id=$2",
      [activatedAt.subtract({ hours: 999 }).toString(), cancelled]
    );
    expect(await need()).toBeNull();
    expect(dotypos.calls.listActiveReservationsPage).toBe(2);
    await book(now.add({ minutes: 45 }), now.add({ hours: 1 }));
    expect(await need()).toBe("2027-01-11T10:15:00Z");
    expect(dotypos.calls.listActiveReservationsPage).toBe(4);
  });

  test("eight visits share six finish ticks in a day with six-hourly recovery", async () => {
    const first = Temporal.Instant.from("2027-01-11T00:00:00Z");
    await seed({ _tag: "ReservationFinished" }, first.subtract({ hours: 12 }));
    await pool.query("update customer_event_sweeps set swept_until=$1", [
      first.subtract({ hours: 6 }).toString(),
    ]);
    const finishes = [605, 611, 662, 789, 932, 939, 1049, 1165];
    for (const minutes of finishes) {
      const end = first.add({ minutes });
      await book(end.subtract({ hours: 1 }), end);
    }
    // A six-hour net and one pending task per instant. Unit commits arm
    // a two-minute follow-up. Count even superseded delivery checks.
    const net = [0, 6, 12, 18].map((hours) => first.add({ hours }).toString());
    const pending = new Set(net);
    const runs: string[] = [];
    const ticks: string[] = [];
    while (pending.size) {
      const next = [...pending]
        .map((value) => Temporal.Instant.from(value))
        .sort(Temporal.Instant.compare)[0];
      if (
        !next ||
        Temporal.Instant.compare(next, first.add({ hours: 24 })) >= 0
      )
        break;
      pending.delete(next.toString());
      runs.push(next.toString());
      expect(runs.length).toBeLessThan(96);
      const summary = await plan(next, net.includes(next.toString()));
      if (summary.sweepPagesPlanned > 0 && !net.includes(next.toString()))
        ticks.push(next.toString());
      const due = await need(next);
      if (due)
        pending.add(
          Temporal.Instant.fromEpochMilliseconds(
            wakeBucket(
              next.epochMilliseconds,
              Temporal.Instant.from(due).epochMilliseconds
            )
          ).toString()
        );
      if (queue.pending().length) {
        await drain(next);
        pending.add(next.add({ minutes: 2 }).toString());
      }
    }
    expect(ticks).toEqual(
      [615, 675, 795, 945, 1050, 1170].map((minutes) =>
        first.add({ minutes }).toString()
      )
    );
    expect(runs.length).toBe(42);
    expect(
      (
        await pool.query(
          "select count(*)::int as n from customer_events where kind='reservation-finished'"
        )
      ).rows[0].n
    ).toBe(8);
  }, 120000);

  test("a failed visit read retries for one day without hiding an earlier deadline and resets on success", async () => {
    await seed({ _tag: "ReservationFinished" });
    await reservation(activatedAt.subtract({ hours: 1000 }));
    const fail = () =>
      dotypos.fail(
        new DotyposUnavailable({
          operation: "listActiveReservationsPage",
          reason: "timeout",
        })
      );
    const restore = fail();
    expect(await need()).toBe(now.add({ minutes: 13 }).toString());
    await unit({ kind: "deliver", status: "enqueued", enqueuedAt: now });
    expect(await need()).toBe(
      now.add({ minutes: 10, milliseconds: 1 }).toString()
    );
    const nextDay = now.add({ hours: 24 });
    await pool.query("delete from email_campaign_automation_work_units");
    expect(await need(nextDay.subtract({ minutes: 2 }))).toBe(
      nextDay.toString()
    );
    expect(await need(nextDay)).toBeNull();
    restore();
    expect(await need(nextDay)).toBeNull();
    fail();
    expect(await need(nextDay)).toBe(nextDay.add({ minutes: 13 }).toString());
  });

  test("a version edit still covers the last unswept visit before the edit", async () => {
    const { campaignId } = await seed({ _tag: "ReservationFinished" });
    await book(now.subtract({ minutes: 10 }), now.add({ seconds: 30 }));
    await book(now, now.add({ hours: 1 }));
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
    await drain(tick);
    await plan(tick);
    await drain(tick);
    expect(await need(tick)).toBeNull();
  });

  test("missing captures trigger reconciliation even before there is an outbox event", async () => {
    await seed({ _tag: "ReservationBooked" });
    await reservation(now);
    expect(await need()).toBe(now.add({ minutes: 13 }).toString());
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
    expect(await need()).toBe(now.add({ minutes: 13 }).toString());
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
        late.add({ minutes: 10, milliseconds: 1 }).toString()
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
      expect(await need()).toBe(now.add({ minutes: 13 }).toString());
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

  test("overdue run steps stop asking for retries after a day at the same step", async () => {
    const automation = await seedFlowAutomation(db, {
      activatedAt,
      flow: automationFlowOf(),
    });
    await seedAutomationRun(db, {
      ...automation,
      customerId: customer,
      stepId: "send",
      phase: "ready",
      stepEnteredAt: now,
      dueAt: now,
    });
    expect(await read()).toEqual({
      due: now.add({ minutes: 13 }).epochMilliseconds,
      outstanding: 1,
      agedOut: 0,
    });
    expect(await read(now.add({ hours: 24 }))).toEqual({
      due: null,
      outstanding: 1,
      agedOut: 1,
    });
  });

  test("a lost enqueue, live claim and planned preview compete independently with stale work", async () => {
    await unit({
      kind: "deliver",
      status: "enqueued",
      createdAt: now.subtract({ hours: 24 }),
      enqueuedAt: now,
    });
    expect(await read()).toEqual({ due: null, outstanding: 1, agedOut: 1 });
    await unit({ kind: "preview", status: "planned" });
    expect(await read()).toMatchObject({ outstanding: 2, agedOut: 1 });
    expect(await need()).toBe(now.add({ minutes: 13 }).toString());
    await unit({ kind: "deliver", status: "enqueued", enqueuedAt: now });
    expect(await need()).toBe(
      now.add({ minutes: 10, milliseconds: 1 }).toString()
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
    expect(await need()).toBe(now.add({ minutes: 13 }).toString());
    await plan();
    await pool.query(
      "update email_campaign_automation_work_units set status='failed',settled_at=$1,failures=3,created_at=$1",
      [now.toString()]
    );
    expect(await need()).toBe(now.add({ minutes: 4 }).toString());
    const nextDay = now.add({ hours: 24 });
    await pool.query(
      "update email_campaign_automation_work_units set settled_at=$1, failures=6",
      [nextDay.toString()]
    );
    expect(await read(nextDay)).toEqual({
      due: null,
      outstanding: 1,
      agedOut: 1,
    });
    await pool.query(
      "update customer_event_sweeps set window_starts_at=null,window_ends_at=null,next_page=null"
    );
    expect(await need()).toBeNull();
  });
});
