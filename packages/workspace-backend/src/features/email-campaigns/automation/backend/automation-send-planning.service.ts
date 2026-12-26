import type {
  AutomationRunId,
  AutomationVersionId,
} from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-identifiers";
import type { CampaignId } from "@deskohub/workspace-domain/features/email-campaigns/campaign-identifiers";
import {
  and,
  asc,
  eq,
  inArray,
  isNull,
  notExists,
  type SQL,
  sql,
} from "drizzle-orm";
import { Array as Arr, Context, Effect, Layer } from "effect";
import {
  WorkspaceDatabase,
  type WorkspaceDatabaseClient,
  WorkspaceTransaction,
} from "../../../../db/database.service";
import {
  emailCampaignAutomationScheduleFires as fires,
  emailCampaignAutomationRuns as runs,
  emailCampaignAutomationVersions as versions,
} from "../../../../db/schema";
import type { DatabaseQueryError } from "../../../../db/sql-constraint";
import { readsTriggeringVisit } from "../automation-trigger-verification";
import { fireHoldsSends, holdingFire } from "./automation-fire-addresses";
import { lockAutomationForEngine } from "./automation-lifecycle-lock";
import {
  type AutomationRunTrigger,
  automationRunTriggerColumns,
  withAutomationRunTrigger,
} from "./automation-run-trigger";
import { planAutomationRunUnits } from "./automation-run-units";

import { deliverUnitRunLimit, plannedDeliverUnit } from "./deliver";

/** What planner step 7 did, for the plan summary. */
export type AutomationSendPlan = {
  /** Runs given to a deliver unit. */
  readonly runsPlanned: number;
  /** Deliver units planned. */
  readonly unitsPlanned: number;
};

/** The plan when nothing was due. */
export const emptyAutomationSendPlan: AutomationSendPlan = {
  runsPlanned: 0,
  unitsPlanned: 0,
};

/** Runs one planning pass packs at most; the rest wait for the next tick. */
const sendPlanningRunLimit = 1_000;

interface IAutomationSendPlanning {
  /**
   * Planner step 7 (§5.9): packs unplanned `ready` runs at Send steps of
   * active automations into deliver units of at most 100 runs per version.
   * Runs its own short idempotent transaction, so overlapping planners are
   * harmless.
   */
  readonly plan: (
    at: Temporal.Instant
  ) => Effect.Effect<AutomationSendPlan, DatabaseQueryError>;
}

/** A `ready`, unowned run at its version's Send step, row-locked by the caller. */
export type DeliverStepRun = {
  readonly id: AutomationRunId;
  readonly campaignId: CampaignId;
  readonly versionId: AutomationVersionId;
  readonly trigger: AutomationRunTrigger;
  /**
   * Whether its Send skips pass holders: the guard before the provider
   * request decides each customer alone, so the run delivers alone.
   */
  readonly skipsPassHolders: boolean;
};

/**
 * Leaves out runs whose schedule fire still waits for all its customers to
 * enter (`fireHoldsSends`): an address is judged for everyone sharing it.
 * `planEnteredFireSends` plans them once all are in, or the planner when
 * the wait is over.
 */
const withoutHeldSends = Effect.fnUntraced(function* (
  ready: readonly DeliverStepRun[],
  at: Temporal.Instant
) {
  const scheduled = ready.filter(({ trigger }) => trigger.kind === "schedule");
  if (scheduled.length === 0) return ready;
  const { db } = yield* WorkspaceTransaction;
  const holding = new Map(
    (yield* db
      .select({ campaignId: fires.campaignId, fireAt: fires.fireAt })
      .from(fires)
      .where(
        and(
          inArray(fires.campaignId, [
            ...new Set(scheduled.map(({ campaignId }) => campaignId)),
          ]),
          fireHoldsSends(at)
        )
      )).map(({ campaignId, fireAt }) => [campaignId, fireAt])
  );
  return ready.filter(({ campaignId, trigger }) => {
    const fireAt = holding.get(campaignId);
    return (
      trigger.kind !== "schedule" ||
      fireAt === undefined ||
      !trigger.at.equals(fireAt)
    );
  });
});

/**
 * Plans the send-ready runs of a step reached within a commit. Those their
 * fire still holds stay `ready`.
 */
export const planReachedSends = (
  ready: readonly DeliverStepRun[],
  at: Temporal.Instant
) =>
  withoutHeldSends(ready, at).pipe(
    Effect.flatMap((deliverable) => planDeliverRuns(deliverable, at))
  );

/**
 * Packs send-ready runs into deliver units of at most 100 runs per version,
 * in the given order, and each unit takes its runs by compare-and-set.
 * Pass reminders and runs whose Send skips pass holders each get a unit of
 * their own, so one customer's guard verdict or unknown provider outcome
 * never holds another's email. The
 * caller holds the automations' lifecycle locks and the runs' row locks
 * (§5.4): the planner after its locking read, a condition unit's commit for
 * the runs it just passed (D36).
 */
const planDeliverRuns = (
  ready: readonly DeliverStepRun[],
  at: Temporal.Instant
) => {
  // A send records one recipient row per customer. Each pass needs its own
  // send, even when two pass runs target the same customer.
  const byDelivery = Map.groupBy(ready, (run) =>
    run.trigger._tag === "PassReminder" || run.skipsPassHolders
      ? `run:${run.id}`
      : `version:${run.versionId}`
  );
  const planned = [...byDelivery.values()]
    .flatMap((ofVersion) => Arr.chunksOf(ofVersion, deliverUnitRunLimit))
    .map((chunk) => {
      const runIds = chunk.map((run) => run.id);
      return {
        runIds,
        unit: plannedDeliverUnit({
          campaignId: chunk[0].campaignId,
          versionId: chunk[0].versionId,
          runIds,
          reservations: chunk.filter(
            ({ trigger }) =>
              trigger._tag === "Reservation" &&
              readsTriggeringVisit(trigger.kind)
          ).length,
          customers: chunk.length,
          readsPassDeskLabel: chunk[0].trigger.kind === "unlimited-ending",
          at,
        }),
      };
    });
  return planAutomationRunUnits(planned, at).pipe(
    Effect.map(
      (owned): AutomationSendPlan => ({
        runsPlanned: owned.reduce((total, ofUnit) => total + ofUnit.length, 0),
        unitsPlanned: owned.length,
      })
    )
  );
};

/** The run's version's Send step, when the run is at it, matching `extra`. */
const atSendStep = (extra?: SQL) => sql`exists (
    select 1 from jsonb_array_elements(${versions.flow} -> 'steps') as step
    where step ->> '_tag' = 'Send' and step ->> 'id' = ${runs.stepId}${extra ? sql` and ${extra}` : sql``}
  )`;

/** An unplanned `ready` run at its version's Send step no fire holds. */
const readyToSend = (
  db: Pick<WorkspaceDatabaseClient, "select">,
  at: Temporal.Instant
) =>
  and(
    eq(runs.status, "active"),
    eq(runs.phase, "ready"),
    isNull(runs.workUnitId),
    atSendStep(),
    notExists(holdingFire(db, at))
  );

/**
 * Send-ready runs in version and id order. Runs another planner holds are
 * skipped, and the ownership CAS rechecks the rest.
 */
const selectReadyRuns = (
  db: Pick<WorkspaceDatabaseClient, "select">,
  at: Temporal.Instant,
  of: SQL | undefined
) =>
  db
    .select({
      id: runs.id,
      campaignId: runs.campaignId,
      versionId: runs.versionId,
      dotyposCustomerId: runs.dotyposCustomerId,
      ...automationRunTriggerColumns,
      skipsPassHolders: atSendStep(
        sql`step -> 'skipPassHolders' = 'true'::jsonb`
      ).mapWith(Boolean),
    })
    .from(runs)
    .innerJoin(versions, eq(versions.id, runs.versionId))
    .where(and(readyToSend(db, at), of))
    .orderBy(asc(runs.versionId), asc(runs.id))
    .limit(sendPlanningRunLimit)
    .for("update", { of: runs, skipLocked: true })
    .pipe(Effect.map((rows) => rows.map(withAutomationRunTrigger)));

/**
 * Plans the sends that waited for their schedule fire, in the commit that
 * entered its last customers, so they go out within the same tick. The
 * caller holds the automation's lifecycle lock.
 */
export const planEnteredFireSends = Effect.fn(
  "automationSendPlanning.planEnteredFire"
)(function* (input: {
  readonly campaignId: CampaignId;
  readonly fireAt: Temporal.Instant;
  readonly at: Temporal.Instant;
}) {
  const { db } = yield* WorkspaceTransaction;
  const ofFire = and(
    eq(runs.campaignId, input.campaignId),
    eq(runs.triggerKind, "schedule"),
    eq(runs.triggerAt, input.fireAt)
  );
  for (;;) {
    const ready = yield* selectReadyRuns(db, input.at, ofFire);
    const { runsPlanned } = yield* planDeliverRuns(ready, input.at);
    // Planned runs leave the selection, so the rest come next.
    if (ready.length < sendPlanningRunLimit || runsPlanned === 0) return;
  }
});

export class AutomationSendPlanning extends Context.Service<
  AutomationSendPlanning,
  IAutomationSendPlanning
>()("@deskohub-workspace/email-campaigns/AutomationSendPlanning") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db, transaction } = yield* WorkspaceDatabase;

      /**
       * The automations with send-ready runs that are still active, under
       * their lifecycle locks taken first (§5.4).
       */
      const lockActiveAutomations = (at: Temporal.Instant) =>
        db
          .selectDistinct({ campaignId: runs.campaignId })
          .from(runs)
          .innerJoin(versions, eq(versions.id, runs.versionId))
          .where(readyToSend(db, at))
          .orderBy(asc(runs.campaignId))
          .pipe(
            Effect.flatMap((pending) =>
              Effect.filter(pending, ({ campaignId }) =>
                lockAutomationForEngine(campaignId).pipe(
                  Effect.map((lifecycle) => lifecycle.status === "active")
                )
              )
            ),
            Effect.map((active) => active.map(({ campaignId }) => campaignId))
          );

      const plan = (at: Temporal.Instant) =>
        lockActiveAutomations(at).pipe(
          Effect.flatMap((campaignIds) =>
            campaignIds.length === 0
              ? Effect.succeed([])
              : selectReadyRuns(
                  db,
                  at,
                  inArray(runs.campaignId, [...campaignIds])
                )
          ),
          Effect.flatMap((ready) => planDeliverRuns(ready, at))
        );

      return {
        plan: (at) =>
          transaction(plan(at)).pipe(
            Effect.withSpan("AutomationSendPlanning.plan")
          ),
      };
    })
  );

  static Live = this.Default.pipe(Layer.provide(WorkspaceDatabase.Default));
}
