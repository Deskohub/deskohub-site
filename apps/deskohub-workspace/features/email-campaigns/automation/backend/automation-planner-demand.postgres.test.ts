import "@/shared/testing/workspace-test-env";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  DotyposReservationIdSchema,
  DotyposUnavailable,
} from "@deskohub/dotypos";
import type { AutomationTrigger } from "@deskohub/workspace-admin-api";
import { noRecoveryNeeded } from "@deskohub/workspace-backend/db/recovery-need";
import { makeWriteWake } from "@deskohub/workspace-backend/db/recovery-wake";
import {
  AutomationPlanner,
  emailAutomationJob,
} from "@deskohub/workspace-backend/features/email-campaigns/automation/backend/automation-planner.service";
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
import {
  automationScenarioLayer,
  makeEngineDotypos,
  makeEngineFixtures,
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
  const read = (at = now) => runEngineAt(job.nextNeed(at), layer, at);
  const need = async (at = now) => {
    const { due } = await read(at);
    return due === null
      ? null
      : Temporal.Instant.fromEpochMilliseconds(due).toString();
  };
  const plan = (at = now, scheduled = false) =>
    runEngineAt(
      Effect.flatMap(AutomationPlanner, (p) =>
        scheduled ? p.plan : p.planDue
      ).pipe(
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
      "update email_campaign_automation_engine set visit_lookup_failed_at=null"
    );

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
